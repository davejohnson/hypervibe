import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ServiceRepository } from '../../adapters/db/repositories/service.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { classifyErrorToDiagnostic, failureDiagnostic, FailureDiagnosticError } from '../../domain/errors/failure-diagnostic.js';
import type { ObservedState } from '../../domain/ports/observe.port.js';
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import { registerCoreTools } from '../../tools/core.tools.js';

let dbDir: string;

beforeEach(() => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-plan-transient-1283-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(dbDir, 'state.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function setupProject(options: { nativeAutoDeploy?: boolean; verifiedConnection?: boolean } = {}) {
  const ctx = createCommandContext();
  const registry = new CommandRegistry();
  registerCoreTools(registry, ctx);

  const project = new ProjectRepository().create({
    name: 'shop-app',
    defaultPlatform: 'railway',
    gitRemoteUrl: 'https://github.com/acme/shop-app.git',
  });
  new ServiceRepository().create({
    projectId: project.id,
    name: 'web',
    buildConfig: {},
    envVarSpec: {},
  });
  new EnvironmentRepository().create({
    projectId: project.id,
    name: 'production',
    platformBindings: {
      provider: 'railway',
      projectId: 'rp-1',
      environmentId: 're-prod',
      services: {
        web: { serviceId: 'svc-web', source: { repo: 'acme/shop-app', branch: 'main' } },
      },
    },
  });
  new SpecStore().replace(project, {
    version: 1,
    project: project.name,
    gitRemoteUrl: project.gitRemoteUrl,
    environments: {
      production: {
        hosting: { provider: 'railway' },
        services: { web: { startCommand: 'npm start' } },
        ...(options.nativeAutoDeploy
          ? { deploy: { strategy: 'branch', trigger: 'native', branch: 'main', autoDeploy: true } }
          : {}),
      },
    },
  });

  if (options.verifiedConnection !== false) {
    const connRepo = new ConnectionRepository();
    const conn = connRepo.create({
      provider: 'railway',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'rw-verified-token' }),
    });
    connRepo.updateStatus(conn.id, 'verified');
  }

  return { ctx, registry, project };
}

function healthyObserved(overrides: Partial<ObservedState> = {}): ObservedState {
  return {
    provider: 'railway',
    projectId: 'rp-1',
    environmentId: 're-prod',
    projectExists: true,
    observedAt: new Date().toISOString(),
    databases: [],
    caches: [],
    storage: [],
    completeness: {
      project: 'complete',
      environment: 'complete',
      services: 'complete',
      databases: 'complete',
      caches: 'complete',
      storage: 'complete',
    },
    partial: false,
    warnings: [],
    services: [{
      name: 'web',
      externalId: 'svc-web',
      workloadKind: 'web',
      config: { startCommand: 'npm start' },
      customDomains: [],
      source: { repo: 'acme/shop-app', branch: 'main' },
      sourceState: 'connected',
      autoDeployEnabled: true,
      envVarKeys: [],
      envVarHashes: {},
      status: 'running',
    }],
    ...overrides,
  };
}

describe('issue #1283: transient provider observation failures during hv_plan', () => {
  it('retries read-only transport failures, reports PROVIDER_ERROR without connectionSetup or phantom auto-deploy actions', async () => {
    const { registry, project } = setupProject({ nativeAutoDeploy: true, verifiedConnection: true });
    const observe = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'railway',
        capabilities: { supportsObserve: true },
        observe,
      } as never,
    });

    const res = await registry.execute('hv_plan', { project: project.name, env: 'production' }) as {
      ok: boolean;
      hint?: string;
      next?: string[];
      agentInstruction?: { action: string; message: string };
      error?: { code: string; message: string; details?: Record<string, unknown> };
    };

    // Bounded automatic retry on transport failure (initial attempt + 2 retries = 3 attempts)
    expect(observe).toHaveBeenCalledTimes(3);
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('PROVIDER_ERROR');
    expect(res.error?.message).toMatch(/could not read|failed to read|fetch failed/i);
    expect(res.error?.details?.connectionSetup).toBeUndefined();
    expect(res.error?.details?.diagnostic).toMatchObject({
      category: 'network',
      provider: 'railway',
      operation: 'observe_hosting',
    });
    expect(res.hint).not.toMatch(/not connected on this Mac/i);
    expect(res.hint).toMatch(/retry|re-run hv_plan/i);
    expect(res.agentInstruction?.action).toBe('stop_and_report');
    expect(res.next).toEqual(['hv_plan']);
  });

  it('recovers transparently when a transient fetch failure clears on retry', async () => {
    const { registry, project } = setupProject({ nativeAutoDeploy: true, verifiedConnection: true });
    const observe = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { cause: Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }) }))
      .mockResolvedValueOnce(healthyObserved());

    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'railway',
        capabilities: { supportsObserve: true },
        observe,
      } as never,
    });

    const res = await registry.execute('hv_plan', { project: project.name, env: 'production' }) as {
      ok: boolean;
      data?: { actions: unknown[]; blocked: unknown[] };
    };

    expect(observe).toHaveBeenCalledTimes(3);
    expect(res.ok).toBe(true);
    expect(res.data?.blocked).toEqual([]);
    expect(res.data?.actions).toEqual([]);
  });

  it('reports transient 429/5xx failures on non-native plans without retrying 429 and without emitting connectionSetup', async () => {
    const { registry, project } = setupProject({ nativeAutoDeploy: false, verifiedConnection: true });
    const throttle = new FailureDiagnosticError(
      failureDiagnostic({ category: 'rate_limit', provider: 'railway', operation: 'observe_hosting', httpStatus: 429, retryAfterSeconds: 30 }),
      'HTTP 429 Too Many Requests'
    );
    const observe = vi.fn().mockRejectedValue(throttle);
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'railway',
        capabilities: { supportsObserve: true },
        observe,
      } as never,
    });

    const res = await registry.execute('hv_plan', { project: project.name, env: 'production' }) as {
      ok: boolean;
      hint?: string;
      error?: { code: string; details?: Record<string, unknown> };
    };

    // Rate-limit errors must NOT be blindly retried
    expect(observe).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('PROVIDER_ERROR');
    expect(res.error?.details?.connectionSetup).toBeUndefined();
    expect(res.error?.details?.diagnostic).toMatchObject({ category: 'rate_limit', httpStatus: 429, retryAfterSeconds: 30 });
    expect(res.hint).toMatch(/30 seconds/i);
  });

  it('counterexample: classifies legitimate unverified auto-deploy targets as prerequisite blocks, never missing connections', async () => {
    const { registry, project } = setupProject({ nativeAutoDeploy: true, verifiedConnection: true });
    const observe = vi.fn().mockResolvedValue(healthyObserved({
      services: [{
        name: 'web',
        externalId: 'svc-web',
        workloadKind: 'web',
        config: { startCommand: 'npm start' },
        customDomains: [],
        source: { repo: 'acme/shop-app', branch: 'other-branch' },
        sourceState: 'connected',
        autoDeployEnabled: false,
        envVarKeys: [],
        envVarHashes: {},
        status: 'running',
      }],
    }));
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'railway',
        capabilities: { supportsObserve: true },
        observe,
      } as never,
    });

    const res = await registry.execute('hv_plan', { project: project.name, env: 'production' }) as {
      ok: boolean;
      hint?: string;
      data?: { blocked: Array<{ category?: string; reason?: string }>; connectionSetup?: unknown };
    };

    expect(res.ok).toBe(true);
    expect(res.data?.blocked).toHaveLength(1);
    expect(res.data?.blocked[0]?.category).toBe('prerequisite');
    expect(res.data?.connectionSetup).toBeUndefined();
    expect(res.hint).not.toMatch(/not connected on this Mac/i);
  });

  it('counterexample: preserves missing-connection guidance when no verified connection exists and avoids classifying programming TypeErrors as network', async () => {
    expect(classifyErrorToDiagnostic(new TypeError('Cannot read properties of undefined (reading "foo")'), {
      provider: 'railway',
      operation: 'observe_hosting',
    }).category).toBe('unknown');

    const { registry, project } = setupProject({ nativeAutoDeploy: true, verifiedConnection: false });
    const res = await registry.execute('hv_plan', { project: project.name, env: 'production' }) as {
      ok: boolean;
      hint?: string;
      data?: { connectionSetup?: unknown[] };
    };

    expect(res.ok).toBe(true);
    expect(res.data?.connectionSetup?.length).toBeGreaterThan(0);
    expect(res.hint).toMatch(/not connected on this Mac/i);
  });
});
