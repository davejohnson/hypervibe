import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../../test/imperative-fixture-provider.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { ServiceRepository } from '../../../adapters/db/repositories/service.repository.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import type { ObservedState } from '../../ports/observe.port.js';
import { hashEnvValue } from '../../ports/observe.port.js';
import { SpecStore } from '../../spec/spec.store.js';
import { adapterFactory } from '../../services/adapter.factory.js';
import { parseDelegatedSecretBindings } from '../../services/delegated-secret.service.js';
import { createToolContext } from '../../../application/context.js';
import { executePlanApply } from '../../../application/apply-plan.js';
import { PlanService } from '../plan.service.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

const KEY = 'OWNER_API_KEY';
const SERVICES = ['web', 'worker'];
const OWNER_VALUE = 'value-the-owner-set-on-the-provider';

describe('accepting a delegated secret value that is already live', () => {
  let tempDir: string;
  let project: ReturnType<ProjectRepository['create']>;
  let live: Map<string, string>;
  let setEnvVars: ReturnType<typeof vi.fn>;

  function observed(): ObservedState {
    return {
      provider: 'fixture-imperative', observedAt: new Date().toISOString(), projectExists: true,
      projectId: 'rail-project', environmentId: 'rail-environment',
      services: SERVICES.map((name) => ({
        name, externalId: `rail-${name}`, workloadKind: name === 'worker' ? 'worker' as const : 'web' as const,
        customDomains: [], config: {}, sourceState: 'disconnected' as const,
        envVarKeys: live.has(name) ? [KEY] : [],
        envVarHashes: (live.has(name) ? { [KEY]: hashEnvValue(live.get(name)!) } : {}) as Record<string, string>,
        status: 'running' as const,
      })),
      databases: [], partial: false, warnings: [],
    };
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-accept-live-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
    live = new Map(SERVICES.map((name) => [name, OWNER_VALUE]));
    project = new ProjectRepository().create({ name: 'accept-live-app', defaultPlatform: 'fixture-imperative' });
    new SpecStore().replace(project, {
      version: 1, project: project.name,
      secrets: { [KEY]: { principal: 'github:owner', environments: ['production'] } },
      environments: { production: { hosting: { provider: 'fixture-imperative' }, services: { web: {}, worker: { workloadKind: 'worker' } } } },
    });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production', platformBindings: {
      provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'rail-environment',
      services: { web: { serviceId: 'rail-web' }, worker: { serviceId: 'rail-worker' } },
    } });
    for (const name of SERVICES) new ServiceRepository().create({ projectId: project.id, name, buildConfig: { workloadKind: name === 'worker' ? 'worker' : 'web' }, envVarSpec: {} });
    const connection = new ConnectionRepository().create({ provider: 'fixture-imperative', credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'railway-account-token' }) });
    new ConnectionRepository().updateStatus(connection.id, 'verified');
    setEnvVars = vi.fn(async () => ({ success: true, message: 'synced' }));
    const adapter = {
      name: 'fixture-imperative',
      capabilities: { supportedBuilders: ['nixpacks'], supportedComponents: [], supportsAutoWiring: true, supportsHealthChecks: true,
        supportsCronSchedule: true, supportsReleaseCommand: false, supportsMultiEnvironment: true, managedTls: true, supportsAutoScaling: true, supportsObserve: true },
      connect: async () => {}, verify: async () => ({ success: true }),
      ensureProject: async () => ({ success: true, message: 'exists', data: { projectId: 'rail-project', environmentId: 'rail-environment' } }),
      observe: vi.fn(async () => observed()), setEnvVars,
      deploy: vi.fn(async (service: { id: string; name: string }) => ({ serviceId: service.id, externalId: `rail-${service.name}`, status: 'deployed' as const, receipt: { success: true, message: 'deployed' } })),
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter } as never);
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const plan = (acceptLiveSecrets?: string[]) => new PlanService().plan(project, 'production', { includeEnvFile: false, ...(acceptLiveSecrets ? { acceptLiveSecrets } : {}) });
  async function apply(planRunId: string) {
    const current = new SpecStore().get(project)!;
    return executePlanApply(createToolContext(), { project, spec: current.spec, specRevision: current.revision, planId: planRunId, confirmActions: [] });
  }
  const bindings = () => parseDelegatedSecretBindings(new EnvironmentRepository().findByProjectAndName(project.id, 'production')!);
  const wroteKey = () => setEnvVars.mock.calls.some(([, , vars]) => KEY in (vars as Record<string, string>));

  it('still asks for the value when nobody said to accept it', async () => {
    const planned = await plan();
    if ('error' in planned) throw new Error(planned.error);
    expect(planned.inputRequired.map(({ key }) => key)).toEqual([KEY]);
  });

  it('records the live fingerprint, writes nothing, and is in sync afterwards', async () => {
    const planned = await plan([KEY]);
    if ('error' in planned) throw new Error(planned.error);
    expect(planned.inputRequired).toEqual([]);
    expect(planned.actions.find((action) => action.id === `secret:${KEY}`)).toMatchObject({
      type: 'update', metadata: { acceptLive: true, expectedValueHash: hashEnvValue(OWNER_VALUE), inputProvided: false },
    });
    expect(bindings()).toEqual([]);

    expect(await apply(planned.planRunId)).toMatchObject({ kind: 'executed', result: { success: true } });

    expect(wroteKey()).toBe(false);
    expect(bindings()).toEqual([expect.objectContaining({ name: KEY, principal: 'github:owner', valueHash: hashEnvValue(OWNER_VALUE) })]);
    const again = await plan();
    if ('error' in again) throw new Error(again.error);
    expect(again.inputRequired).toEqual([]);
    expect(again.actions.find((action) => action.id === `secret:${KEY}`)).toMatchObject({ type: 'noop' });
  });

  it('accepts nothing when the live value changed between review and apply', async () => {
    const planned = await plan([KEY]);
    if ('error' in planned) throw new Error(planned.error);
    for (const name of SERVICES) live.set(name, 'a-different-value-set-after-review');

    const result = await apply(planned.planRunId);

    expect(result).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(bindings()).toEqual([]);
    expect(wroteKey()).toBe(false);
  });

  it('refuses to plan when there is no single live value to accept', async () => {
    live.set('worker', 'worker-holds-another-value');
    expect(await plan([KEY])).toEqual({ error: expect.stringContaining('differs between services') });
    live.clear();
    expect(await plan([KEY])).toEqual({ error: expect.stringContaining(`no live value of ${KEY} to accept`) });
    expect(await plan(['NOT_DECLARED'])).toEqual({ error: expect.stringContaining('acceptLiveSecrets can name only delegated secret slots') });
  });
});
