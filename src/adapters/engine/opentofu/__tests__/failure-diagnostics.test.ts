import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { OpenTofuEngine } from '../engine.js';
import { classifyCloudOrgPolicyDiagnostics } from '../gcp-org-diagnostics.js';
import { verifyEngineVersion } from '../runner.js';
import { ensureEngineBinary } from '../install.js';
import { configurationDigest, engineStatePaths, ensureEngineStateDirectories, fileDigest } from '../workspace.js';
import { OPENTOFU_VERSION } from '../versions.js';
import { ConvergeExecutor, engineSegmentActionResult } from '../../../../domain/plan/converge.executor.js';
import { failureDiagnosticSchema } from '../../../../domain/errors/failure-diagnostic.js';
import { SqliteAdapter } from '../../../db/sqlite.adapter.js';
import { ProjectRepository } from '../../../db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../db/repositories/environment.repository.js';
import { RunRepository } from '../../../db/repositories/run.repository.js';
import { openTofuEngine, recordEnginePlan } from '../../../../application/engine-shared.js';
import { sharedDatabase } from '../../../../application/shared-database/index.js';
import { sharedServerLabels } from '../../../../application/shared-database/server.js';
import { commandError, redactCommandEnvelope } from '../../../../application/results.js';
import type { EngineActionSegment, EngineSegmentResult } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { PlanAction } from '../../../../domain/plan/plan.types.js';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-failure-diag-'));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

function setupSavedPlan(planId: string, addresses: string[]) {
  const state = { provider: 'gcp' as const, projectId: 'demo', environmentId: 'staging', partition: 'environment' as const };
  const paths = engineStatePaths(state, directory);
  ensureEngineStateDirectories(paths);
  const planFile = path.join(paths.plans, `${planId}.tfplan`);
  const config = { files: {}, resources: {} };
  fs.writeFileSync(planFile, `synthetic-plan-${planId}`);
  fs.writeFileSync(path.join(paths.plans, `${planId}.config.json`), JSON.stringify(config));
  const segment: EngineActionSegment = {
    id: `opentofu:${planId}`,
    engine: 'opentofu',
    addresses,
    providerVersions: {},
    engineVersion: OPENTOFU_VERSION,
    planDigest: fileDigest(planFile),
    configurationDigest: configurationDigest(config),
  };
  return { state, segment };
}

function makeAction(id: string, name: string, addresses: string[]): PlanAction {
  return {
    id,
    type: 'update',
    verified: true,
    resource: { kind: 'service', name, provider: 'gcp' },
    reason: `Update ${name}`,
    metadata: {
      engineSegment: {
        id: 'opentofu:seg-1',
        engine: 'opentofu',
        planDigest: 'abc',
        configurationDigest: 'def',
        engineVersion: OPENTOFU_VERSION,
        providerVersions: {},
        addresses,
      },
    },
  };
}

describe('OpenTofu structured failure diagnostics (PR 1 boundary regressions)', () => {
  it('classifies plan exit codes, timeouts, cancellations, truncation, and malformed JSON into validated FailureDiagnostic', async () => {
    const state = { provider: 'gcp' as const, projectId: 'demo', environmentId: 'staging', partition: 'environment' as const };
    const backend = { provider: 'gcp', engine: 'opentofu', capabilities: ['hosting'], providerRequirements: {} } as never;

    const cases = [
      {
        name: 'timeout',
        runResult: { exitCode: null, interrupted: 'timeout' as const, stdout: '', stderr: '' },
        expected: { category: 'timeout', stage: 'plan', interrupted: 'timeout' },
      },
      {
        name: 'cancelled',
        runResult: { exitCode: null, interrupted: 'cancelled' as const, stdout: '', stderr: '' },
        expected: { category: 'cancelled', stage: 'plan', interrupted: 'cancelled' },
      },
      {
        name: 'truncated execution failure',
        runResult: { exitCode: 1, interrupted: undefined, truncated: true as const, stdout: '{not-json\n', stderr: 'Error: failed to read API' },
        expected: { category: 'execution', stage: 'plan', exitCode: 1, truncated: true },
      },
    ];

    for (const testCase of cases) {
      const engine = new OpenTofuEngine({ binary: 'fake', cipher: {} as never, dataDir: directory });
      const boundary = engine as unknown as { prepare(): Promise<unknown>; run(command: { kind: string }): Promise<unknown> };
      vi.spyOn(boundary, 'prepare').mockImplementation(async () => ({ ok: true, directory: fs.mkdtempSync(path.join(directory, 'plan-')), env: {}, redact: [] }));
      vi.spyOn(boundary, 'run').mockResolvedValue(testCase.runResult);

      const planned = await engine.plan({
        backend,
        configuration: { files: {}, resources: {} },
        auth: { env: {}, redact: [] },
        state,
        planId: `plan-${testCase.name.replace(/\s+/g, '-')}`,
      });
      expect(planned.ok).toBe(false);
      if (planned.ok) throw new Error('expected failure');
      expect(planned.diagnostic).toBeDefined();
      expect(() => failureDiagnosticSchema.parse(planned.diagnostic)).not.toThrow();
      expect(planned.diagnostic).toMatchObject(testCase.expected);
    }
  });

  it('reports exact safe unsupported, unapproved, and missing addresses on saved-plan mismatch with zero apply mutations', async () => {
    const approved = ['google_cloud_run_v2_service.web', 'google_storage_bucket.uploads'];
    const { state, segment } = setupSavedPlan('mismatch-1', approved);
    const engine = new OpenTofuEngine({ binary: 'fake', cipher: {} as never, dataDir: directory });
    const boundary = engine as unknown as { prepare(): Promise<unknown>; run(command: { kind: string }): Promise<unknown> };
    vi.spyOn(boundary, 'prepare').mockResolvedValue({ ok: true, directory: fs.mkdtempSync(path.join(directory, 'apply-')), env: {}, redact: [] });

    let applyCalled = false;
    vi.spyOn(boundary, 'run').mockImplementation(async (command) => {
      if (command.kind === 'show-plan') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            resource_changes: [
              // web is approved and present, uploads is missing from plan, worker is unapproved, data_bad is unsupported
              { address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service', change: { actions: ['update'], before: {}, after: {} } },
              { address: 'google_cloud_run_v2_service.worker', type: 'google_cloud_run_v2_service', change: { actions: ['create'], before: null, after: {} } },
              { address: 'google_sql_database_instance.rogue', type: 'google_sql_database_instance', change: { actions: ['delete', 'create', 'update'], before: {}, after: {} } },
            ],
          }),
          stderr: '',
        };
      }
      if (command.kind === 'apply') {
        applyCalled = true;
      }
      throw new Error(`Unexpected command ${command.kind}`);
    });

    const result = await engine.apply({
      backend: { provider: 'gcp', providerRequirements: {} } as never,
      auth: { env: {}, redact: [] },
      state,
      planId: 'mismatch-1',
      segment,
      approvedAddresses: approved,
    });

    expect(applyCalled).toBe(false);
    expect(result.outcomes).toEqual({
      'google_cloud_run_v2_service.web': 'not_started',
      'google_storage_bucket.uploads': 'not_started',
    });
    expect(result.structuredDiagnostics).toHaveLength(1);
    const diag = result.structuredDiagnostics![0]!;
    expect(() => failureDiagnosticSchema.parse(diag)).not.toThrow();
    expect(diag.category).toBe('drift');
    expect(diag.addresses).toEqual(expect.arrayContaining([
      expect.objectContaining({ address: 'google_cloud_run_v2_service.worker', reason: 'unapproved' }),
      expect.objectContaining({ address: 'google_storage_bucket.uploads', reason: 'missing' }),
      expect.objectContaining({ address: 'google_sql_database_instance.rogue', reason: 'unsupported' }),
    ]));
  });

  it('attributes per-address apply failures cleanly, scrubs synthetic secrets, and preserves compatibility with legacy results', async () => {
    const webAddr = 'google_cloud_run_v2_service.web';
    const workerAddr = 'google_cloud_run_v2_service.worker';
    const secretCanary = 'sk_live_canary_9876543210_secret';
    const { state, segment } = setupSavedPlan('multi-addr-1', [webAddr, workerAddr]);
    const engine = new OpenTofuEngine({ binary: 'fake', cipher: {} as never, dataDir: directory });
    const boundary = engine as unknown as { prepare(): Promise<unknown>; run(command: { kind: string }): Promise<unknown> };
    vi.spyOn(boundary, 'prepare').mockImplementation(async () => ({
      ok: true,
      directory: fs.mkdtempSync(path.join(directory, 'apply-')),
      env: {},
      redact: [secretCanary],
    }));

    const applyLines = [
      JSON.stringify({ type: 'apply_complete', hook: { resource: { addr: webAddr }, action: 'update' } }),
      JSON.stringify({ type: 'apply_errored', hook: { resource: { addr: workerAddr }, action: 'update' } }),
      JSON.stringify({
        type: 'diagnostic',
        diagnostic: {
          severity: 'error',
          address: workerAddr,
          summary: `googleapi: Error 403: Permission denied while updating ${secretCanary}`,
          detail: 'Permission iam.serviceAccounts.actAs denied',
        },
      }),
      '{malformed-json-line',
    ].join('\n');

    vi.spyOn(boundary, 'run').mockImplementation(async (command) => {
      if (command.kind === 'show-plan') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            resource_changes: [
              { address: webAddr, type: 'google_cloud_run_v2_service', change: { actions: ['update'], before: {}, after: {} } },
              { address: workerAddr, type: 'google_cloud_run_v2_service', change: { actions: ['update'], before: {}, after: {} } },
            ],
          }),
          stderr: '',
        };
      }
      if (command.kind === 'show-state') {
        return { exitCode: 0, stdout: JSON.stringify({ values: { root_module: { resources: [{ address: webAddr, mode: 'managed' }] } } }), stderr: '' };
      }
      if (command.kind === 'apply') {
        return { exitCode: 1, interrupted: undefined, stdout: applyLines, stderr: '' };
      }
      throw new Error(`Unexpected command ${command.kind}`);
    });

    const result = await engine.apply({
      backend: { provider: 'gcp', providerRequirements: {} } as never,
      auth: { env: {}, redact: [secretCanary] },
      state,
      planId: 'multi-addr-1',
      segment,
      approvedAddresses: [webAddr, workerAddr],
    });

    expect(JSON.stringify(result)).not.toContain(secretCanary);
    expect(result.addressDiagnostics?.[workerAddr]).toBeDefined();
    expect(result.addressDiagnostics?.[webAddr]).toBeUndefined();
    expect(result.addressDiagnostics![workerAddr]![0]).toMatchObject({
      category: 'authorization',
      httpStatus: 403,
    });

    // ConvergeExecutor attributes worker's diagnostic ONLY to worker action, not web action
    const webAction = makeAction('service:web', 'web', [webAddr]);
    const workerAction = makeAction('service:worker', 'worker', [workerAddr]);
    const webResult = engineSegmentActionResult(webAction, { ...segment, addresses: [webAddr] }, result);
    const workerResult = engineSegmentActionResult(workerAction, { ...segment, addresses: [workerAddr] }, result);
    expect(webResult.success).toBe(true);
    expect(webResult.data?.diagnostics).toBeUndefined();
    expect(workerResult.success).toBe(false);
    expect(workerResult.data?.diagnostics).toEqual(result.addressDiagnostics?.[workerAddr]);
    expect(JSON.stringify(workerResult)).not.toContain(secretCanary);

    // Compatibility: legacy EngineSegmentResult without structuredDiagnostics/addressDiagnostics still works
    const legacyResult: EngineSegmentResult = { outcomes: { [workerAddr]: 'failed' }, diagnostics: ['legacy error'] };
    const legacyActionRes = engineSegmentActionResult(workerAction, { ...segment, addresses: [workerAddr] }, legacyResult);
    expect(legacyActionRes.success).toBe(false);
    expect(legacyActionRes.error).toBe('legacy error');
    expect(legacyActionRes.data?.diagnostics).toBeUndefined();
  });

  it('classifies GCP, AWS SCP, and Azure org policy failures into structured policy diagnostics', () => {
    const gcpDeny = classifyCloudOrgPolicyDiagnostics([
      'Error creating DenyPolicy: googleapi: Error 403: Permission "iam.denypolicies.create" denied on resource',
    ]);
    expect(gcpDeny).toEqual([
      expect.objectContaining({ category: 'policy', provider: 'gcp', providerCode: 'roles/iam.denyAdmin', httpStatus: 403 }),
    ]);

    const gcpDomain = classifyCloudOrgPolicyDiagnostics([
      'Error applying IAM policy for cloudrunv2 service: constraints/iam.allowedPolicyMemberDomains allUsers',
    ]);
    expect(gcpDomain).toEqual([
      expect.objectContaining({ category: 'policy', provider: 'gcp', providerCode: 'constraints/iam.allowedPolicyMemberDomains' }),
    ]);

    const awsScp = classifyCloudOrgPolicyDiagnostics([
      'AccessDenied: User is not authorized to perform iam:CreateAccessKey with an explicit deny in a service control policy',
    ]);
    expect(awsScp).toEqual([
      expect.objectContaining({ category: 'policy', provider: 'aws', providerCode: 'SCP:iam:CreateAccessKey' }),
    ]);

    const azurePolicy = classifyCloudOrgPolicyDiagnostics([
      'RequestDisallowedByPolicy: Resource was disallowed by policy',
    ]);
    expect(azurePolicy).toEqual([
      expect.objectContaining({ category: 'policy', provider: 'azure', providerCode: 'RequestDisallowedByPolicy' }),
    ]);
  });

  it('persists redacted structured diagnostics in SQLite ConvergeExecutor receipts and rejects malformed version output cleanly', async () => {
    // 1. Malformed OpenTofu version JSON produces invalid_response diagnostic
    const badBinary = path.join(directory, 'bad-tofu-version');
    fs.writeFileSync(badBinary, '#!/bin/sh\necho "not-json"\n', { mode: 0o755 });
    const ver = await verifyEngineVersion(badBinary, directory);
    expect(ver.ok).toBe(false);
    if (ver.ok) throw new Error('expected version failure');
    expect(ver.diagnostic).toMatchObject({ category: 'invalid_response', provider: 'opentofu', stage: 'version' });

    // 2. ConvergeExecutor persists redacted structured diagnostics into SQLite receipts before redactCommandEnvelope runs
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-diag-db-'));
    const secretCanary = 'ghp_canarySecretToken1234567890abcdefghij';
    const webAddr = 'google_cloud_run_v2_service.web';
    SqliteAdapter.resetInstance();
    try {
      SqliteAdapter.getInstance(path.join(dbDir, 'test.db')).migrate();
      const project = new ProjectRepository().create({ name: 'diag-app', defaultPlatform: 'cloudrun' });
      const env = new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: {} });
      const { state, segment } = setupSavedPlan('persist-diag-1', [webAddr]);
      const action: PlanAction = {
        id: 'service:web',
        type: 'update',
        verified: true,
        resource: { kind: 'service', name: 'web', provider: 'gcp' },
        reason: 'Update web',
        metadata: { engineSegment: segment },
      };
      const executor = new ConvergeExecutor();
      const recorded = recordEnginePlan({
        projectId: project.id,
        environmentId: env.id,
        environmentName: env.name,
        specRevision: 1,
        actions: [action],
        warnings: [],
        engine: { planId: 'persist-diag-1', state },
      });

      const engine = new OpenTofuEngine({ binary: 'fake', cipher: {} as never, dataDir: directory });
      const boundary = engine as unknown as { prepare(): Promise<unknown>; run(command: { kind: string }): Promise<unknown> };
      vi.spyOn(boundary, 'prepare').mockResolvedValue({
        ok: true,
        directory: fs.mkdtempSync(path.join(directory, 'apply-')),
        env: {},
        redact: [secretCanary],
      });
      vi.spyOn(boundary, 'run').mockImplementation(async (command) => {
        if (command.kind === 'show-plan') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              resource_changes: [{ address: webAddr, type: 'google_cloud_run_v2_service', change: { actions: ['update'], before: {}, after: {} } }],
            }),
            stderr: '',
          };
        }
        if (command.kind === 'show-state') {
          return { exitCode: 0, stdout: JSON.stringify({ values: { root_module: { resources: [] } } }), stderr: '' };
        }
        if (command.kind === 'apply') {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              type: 'diagnostic',
              diagnostic: {
                severity: 'error',
                address: webAddr,
                summary: `googleapi: Error 403: constraints/iam.allowedPolicyMemberDomains allUsers leak ${secretCanary}`,
              },
            }),
            stderr: '',
          };
        }
        throw new Error(`Unexpected command ${command.kind}`);
      });

      const converged = await executor.execute({
        planRunId: recorded.planRunId,
        currentSpecRevision: 1,
        confirmActions: [],
        handler: async () => ({ success: false, message: 'unexpected' }),
        segmentHandler: async (seg) => engine.apply({
          backend: { provider: 'gcp', providerRequirements: {} } as never,
          auth: { env: {}, redact: [secretCanary] },
          state,
          planId: 'persist-diag-1',
          segment: seg,
          approvedAddresses: seg.addresses,
        }),
      });

      expect(converged.success).toBe(false);
      expect(converged.receipts).toHaveLength(1);
      expect(converged.receipts[0]?.data?.diagnostics).toEqual([
        expect.objectContaining({
          category: 'policy',
          provider: 'opentofu',
          providerCode: 'constraints/iam.allowedPolicyMemberDomains',
        }),
      ]);
      // Confirm SQLite persisted receipts never contain the synthetic secret canary
      const storedRun = new RunRepository().findById(converged.applyRunId!);
      expect(JSON.stringify(storedRun)).not.toContain(secretCanary);
      expect(JSON.stringify(storedRun?.receipts)).toContain('constraints/iam.allowedPolicyMemberDomains');

      // Confirm CommandEnvelope carries diagnostics cleanly through redaction
      const envError = redactCommandEnvelope(commandError('VALIDATION', 'The infrastructure plan is blocked.', {
        details: { blocked: ['blocked'], diagnostics: converged.receipts[0]?.data?.diagnostics },
      }));
      expect(envError.error?.details).toMatchObject({
        diagnostics: [expect.objectContaining({ category: 'policy', providerCode: 'constraints/iam.allowedPolicyMemberDomains' })],
      });
    } finally {
      SqliteAdapter.resetInstance();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it('scrubs secret-shaped addresses, tolerates unusual network-interrupted addresses, and avoids false HTTP status matches', async () => {
    const secretCanary = 'ghp_canarySecretToken1234567890abcdefghij';
    const secretAddr = `aws_ssm_parameter.items["${secretCanary}"]`;
    const emailAddr = 'aws_iam_user.users["user@example.com"]';
    const webAddr = 'google_cloud_run_v2_service.web';
    const { state, segment } = setupSavedPlan('review-regressions-1', [webAddr, emailAddr]);
    const engine = new OpenTofuEngine({ binary: 'fake', cipher: {} as never, dataDir: directory });
    const boundary = engine as unknown as { prepare(): Promise<unknown>; run(command: { kind: string }): Promise<unknown> };
    vi.spyOn(boundary, 'prepare').mockImplementation(async () => ({
      ok: true,
      directory: fs.mkdtempSync(path.join(directory, 'apply-')),
      env: {},
      redact: [secretCanary],
    }));

    // 1. False HTTP status check on plan(): line 403 / worker-404 must NOT become httpStatus 403/404
    vi.spyOn(boundary, 'run').mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: 'Error: Invalid expression on main.tf.json line 403 for resource worker-404',
    });
    const plannedLine = await engine.plan({
      backend: { provider: 'gcp', engine: 'opentofu', capabilities: ['hosting'], providerRequirements: {} } as never,
      configuration: { files: {}, resources: {} },
      auth: { env: {}, redact: [] },
      state,
      planId: 'plan-line-403',
    });
    expect(plannedLine.ok).toBe(false);
    if (plannedLine.ok) throw new Error('expected failure');
    expect(plannedLine.diagnostic).toMatchObject({ category: 'execution', stage: 'plan' });
    expect(plannedLine.diagnostic?.httpStatus).toBeUndefined();

    // 2. Apply with secret-shaped address, unusual email address interrupted by network timeout, and explicit 403 on web
    const applyLines = [
      JSON.stringify({ type: 'apply_start', hook: { resource: { addr: emailAddr }, action: 'create' } }),
      JSON.stringify({ type: 'apply_errored', hook: { resource: { addr: webAddr }, action: 'update' } }),
      JSON.stringify({
        type: 'diagnostic',
        diagnostic: { severity: 'error', address: webAddr, summary: 'googleapi: Error 403: Permission denied' },
      }),
      JSON.stringify({
        type: 'diagnostic',
        diagnostic: { severity: 'error', address: secretAddr, summary: 'Error updating secret parameter' },
      }),
    ].join('\n');

    vi.spyOn(boundary, 'run').mockImplementation(async (command) => {
      if (command.kind === 'show-plan') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            resource_changes: [
              { address: webAddr, type: 'google_cloud_run_v2_service', change: { actions: ['update'], before: {}, after: {} } },
              { address: emailAddr, type: 'aws_iam_user', change: { actions: ['create'], before: null, after: {} } },
            ],
          }),
          stderr: '',
        };
      }
      if (command.kind === 'show-state') {
        return { exitCode: 0, stdout: JSON.stringify({ values: { root_module: { resources: [] } } }), stderr: '' };
      }
      if (command.kind === 'apply') {
        return { exitCode: null, interrupted: 'timeout', stdout: applyLines, stderr: 'context deadline exceeded' };
      }
      throw new Error(`Unexpected command ${command.kind}`);
    });

    const applied = await engine.apply({
      backend: { provider: 'gcp', providerRequirements: {} } as never,
      auth: { env: {}, redact: [secretCanary] },
      state,
      planId: 'review-regressions-1',
      segment,
      approvedAddresses: [webAddr, emailAddr],
    });

    // Secret-shaped address must never leak into keys or addresses
    expect(JSON.stringify(applied)).not.toContain(secretCanary);
    expect(applied.addressDiagnostics?.[secretAddr]).toBeUndefined();
    // Web's explicit 403 must remain authorization/403 rather than being overwritten with timeout
    expect(applied.addressDiagnostics?.[webAddr]?.[0]).toMatchObject({
      category: 'authorization',
      httpStatus: 403,
    });
    expect(applied.addressDiagnostics?.[webAddr]?.[0]?.interrupted).toBeUndefined();
    // Unusual emailAddr did not throw during network interruption and post-apply show-state still completed
    expect(applied.outcomes[emailAddr]).toBe('unknown');
    expect(applied.structuredDiagnostics?.some((d) => d.category === 'timeout')).toBe(true);
  });

  it('distinguishes malformed show-plan JSON from plan review rejections, bounds repeated errors, and avoids duplicate unsupported/missing addresses', async () => {
    const state = { provider: 'gcp' as const, projectId: 'demo', environmentId: 'staging', partition: 'environment' as const };
    const backend = { provider: 'gcp', engine: 'opentofu', capabilities: ['hosting'], providerRequirements: {} } as never;
    const engine = new OpenTofuEngine({ binary: 'fake', cipher: {} as never, dataDir: directory });
    const boundary = engine as unknown as { prepare(): Promise<unknown>; run(command: { kind: string }): Promise<unknown> };
    vi.spyOn(boundary, 'prepare').mockImplementation(async () => ({ ok: true, directory: fs.mkdtempSync(path.join(directory, 'plan-')), env: {}, redact: [] }));

    // Malformed show-plan JSON -> invalid_response even with verifyPlannedChanges
    vi.spyOn(boundary, 'run').mockImplementation(async (command) => {
      if (command.kind === 'plan') return { exitCode: 2, stdout: '', stderr: '' };
      if (command.kind === 'show-plan') return { exitCode: 0, stdout: '{corrupt-json', stderr: '' };
      throw new Error(`Unexpected ${command.kind}`);
    });
    const badJson = await engine.plan({
      backend,
      configuration: { files: {}, resources: {} },
      auth: { env: {}, redact: [] },
      state,
      planId: 'bad-json-1',
      verifyPlannedChanges: () => true,
    });
    expect(badJson.ok).toBe(false);
    if (badJson.ok) throw new Error('expected failure');
    expect(badJson.diagnostic).toMatchObject({ category: 'invalid_response', stage: 'plan inspection' });

    // Valid show-plan JSON rejected by verifyPlannedChanges -> drift at plan review
    vi.spyOn(boundary, 'run').mockImplementation(async (command) => {
      if (command.kind === 'plan') return { exitCode: 2, stdout: '', stderr: '' };
      if (command.kind === 'show-plan') return { exitCode: 0, stdout: JSON.stringify({ resource_changes: [] }), stderr: '' };
      throw new Error(`Unexpected ${command.kind}`);
    });
    const rejected = await engine.plan({
      backend,
      configuration: { files: {}, resources: {} },
      auth: { env: {}, redact: [] },
      state,
      planId: 'review-reject-1',
      verifyPlannedChanges: () => false,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) throw new Error('expected failure');
    expect(rejected.diagnostic).toMatchObject({ category: 'drift', stage: 'plan review' });

    // Unsupported approved address is not duplicated as missing on saved-plan mismatch
    const rogueAddr = 'google_sql_database_instance.rogue';
    const { segment: mismatchSeg } = setupSavedPlan('unsupported-once-1', [rogueAddr]);
    vi.spyOn(boundary, 'run').mockImplementation(async (command) => {
      if (command.kind === 'show-plan') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            resource_changes: [
              { address: rogueAddr, type: 'google_sql_database_instance', change: { actions: ['delete', 'create', 'update'], before: {}, after: {} } },
            ],
          }),
          stderr: '',
        };
      }
      throw new Error(`Unexpected ${command.kind}`);
    });
    const mismatch = await engine.apply({
      backend,
      auth: { env: {}, redact: [] },
      state,
      planId: 'unsupported-once-1',
      segment: mismatchSeg,
      approvedAddresses: [rogueAddr],
    });
    expect(mismatch.structuredDiagnostics?.[0]?.addresses).toEqual([
      expect.objectContaining({ address: rogueAddr, reason: 'unsupported' }),
    ]);

    // Bounding repeated errors on a single address caps list and sets truncated: true
    const floodAddr = 'google_cloud_run_v2_service.web';
    const { segment: floodSeg } = setupSavedPlan('flood-1', [floodAddr]);
    const floodLines = Array.from({ length: 40 }, (_, i) => JSON.stringify({
      type: 'diagnostic',
      diagnostic: { severity: 'error', address: floodAddr, summary: `Error variant ${i} failed` },
    })).join('\n');
    vi.spyOn(boundary, 'run').mockImplementation(async (command) => {
      if (command.kind === 'show-plan') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            resource_changes: [{ address: floodAddr, type: 'google_cloud_run_v2_service', change: { actions: ['update'], before: {}, after: {} } }],
          }),
          stderr: '',
        };
      }
      if (command.kind === 'show-state') return { exitCode: 0, stdout: JSON.stringify({ values: { root_module: { resources: [] } } }), stderr: '' };
      if (command.kind === 'apply') return { exitCode: 1, stdout: floodLines, stderr: '' };
      throw new Error(`Unexpected ${command.kind}`);
    });
    const flooded = await engine.apply({
      backend,
      auth: { env: {}, redact: [] },
      state,
      planId: 'flood-1',
      segment: floodSeg,
      approvedAddresses: [floodAddr],
    });
    expect(flooded.addressDiagnostics?.[floodAddr]?.length).toBeLessThanOrEqual(10);
    expect(flooded.addressDiagnostics?.[floodAddr]?.some((d) => d.truncated === true)).toBe(true);
  });

  it('keeps shared segment diagnostics without leaking another address failure, and forwards version & shared-database diagnostics', async () => {
    const webAddr = 'google_cloud_run_v2_service.web';
    const workerAddr = 'google_cloud_run_v2_service.worker';
    const webAction = makeAction('service:web', 'web', [webAddr]);
    const workerAction = makeAction('service:worker', 'worker', [workerAddr]);
    const baseSegment: EngineActionSegment = {
      id: 'opentofu:seg-2',
      engine: 'opentofu',
      addresses: [webAddr, workerAddr],
      providerVersions: {},
      engineVersion: OPENTOFU_VERSION,
      planDigest: 'abc',
      configurationDigest: 'def',
    };
    const webDiag = failureDiagnosticSchema.parse({
      category: 'authorization',
      provider: 'opentofu',
      operation: 'apply',
      stage: 'apply',
      httpStatus: 403,
      addresses: [{ address: webAddr, reason: 'failed' }],
    });
    const stateDiag = failureDiagnosticSchema.parse({
      category: 'execution',
      provider: 'opentofu',
      operation: 'apply',
      stage: 'state inspection',
      summary: 'OpenTofu state inspection failed',
    });
    const segResult: EngineSegmentResult = {
      outcomes: { [webAddr]: 'failed', [workerAddr]: 'not_started' },
      diagnostics: ['403 on web', 'state inspection failed'],
      structuredDiagnostics: [webDiag, stateDiag],
      addressDiagnostics: { [webAddr]: [webDiag] },
    };

    const webRes = engineSegmentActionResult(webAction, { ...baseSegment, addresses: [webAddr] }, segResult);
    const workerRes = engineSegmentActionResult(workerAction, { ...baseSegment, addresses: [workerAddr] }, segResult);
    // Web gets both its own 403 and the shared state inspection diagnostic
    expect(webRes.data?.diagnostics).toEqual([webDiag, stateDiag]);
    // Worker gets ONLY the shared state inspection diagnostic, NOT web's 403
    expect(workerRes.data?.diagnostics).toEqual([stateDiag]);

    // ensureEngineBinary & openTofuEngine forward version diagnostic when binary check fails
    const badBinary = path.join(directory, 'bad-tofu-init');
    fs.writeFileSync(badBinary, '#!/bin/sh\necho "not-json"\n', { mode: 0o755 });
    const prevOverride = process.env.HYPERVIBE_TOFU_BINARY;
    process.env.HYPERVIBE_TOFU_BINARY = badBinary;
    try {
      const bin = await ensureEngineBinary();
      expect(bin.ok).toBe(false);
      if (bin.ok) throw new Error('expected binary failure');
      expect(bin.diagnostic).toMatchObject({ category: 'invalid_response', provider: 'opentofu', stage: 'version' });

      const opened = await openTofuEngine();
      expect('blocked' in opened).toBe(true);
      if (!('blocked' in opened)) throw new Error('expected blocked engine');
      expect(opened.diagnostic).toMatchObject({ category: 'invalid_response', provider: 'opentofu', stage: 'version' });
    } finally {
      if (prevOverride === undefined) delete process.env.HYPERVIBE_TOFU_BINARY;
      else process.env.HYPERVIBE_TOFU_BINARY = prevOverride;
    }

    // sharedDatabase.planServerRemoval forwards engine plan diagnostic
    const planDiag = failureDiagnosticSchema.parse({
      category: 'authorization',
      provider: 'opentofu',
      operation: 'plan',
      stage: 'plan',
      httpStatus: 403,
    });
    const removal = await sharedDatabase.planServerRemoval({
      project: { id: 'proj-1', name: 'demo' },
      gcpProjectId: 'demo-gcp',
      region: 'us-central1',
      recorded: [],
      cloud: {
        listServers: async () => ({
          state: 'listed',
          servers: [{
            instanceName: 'hv-demo-shared-1',
            region: 'us-central1',
            runnable: true,
            deletionProtection: false,
            majorVersion: 16,
            labels: sharedServerLabels({ projectId: 'proj-1', gcpProjectId: 'demo-gcp', region: 'us-central1' }),
          }],
        }),
      } as never,
      engine: {
        plan: async () => ({ ok: false, error: 'googleapi: Error 403', diagnostic: planDiag }),
        apply: async () => { throw new Error('unexpected apply'); },
      },
    });
    expect('blocked' in removal).toBe(true);
    if (!('blocked' in removal)) throw new Error('expected blocked removal');
    expect(removal.diagnostic).toEqual(planDiag);
  });
});
