import { afterEach, describe, expect, it, vi } from 'vitest';
import { execute, parse, validate } from 'graphql';
import { RailwayAdapter } from '../railway.adapter.js';
import { inspectRailwayProject } from '../railway-inspection.driver.js';
import type { Environment } from '../../../../domain/entities/environment.entity.js';
import { schema } from './railway-http.fixture.js';

const projectId = 'project-source-contract';
const serviceId = 'shared-web';
const productionId = 'production-instance-environment';
const securityId = 'security-instance-environment';
const scope = { projectId, environmentId: securityId };
const releaseSha = 'a'.repeat(40);
const releaseId = 'acknowledged-production-deployment';
const trigger = (environmentId = productionId) => ({
  id: `trigger-${environmentId}`, projectId, serviceId, environmentId,
  repository: 'owner/sequence', branch: environmentId === productionId ? 'main' : 'security',
});
const connection = (nodes: readonly unknown[], more = false) => ({
  edges: nodes.map(node => ({ node })), pageInfo: { hasNextPage: more, endCursor: more ? 'next' : null },
});

// Synthetic state executed through graphql-request and the pinned official SDL.
// DeploymentTrigger owns projectId/serviceId/environmentId; serviceConnect and
// serviceDisconnect accept only a global Service ID. Official Railway CLI
// b62467ef1b5303e3e340283ed96425dcf9612993, commands/service.rs also documents
// repository connection as service-level. No successful live mutation is claimed.
async function fixture(options: {
  siblings?: boolean; triggers?: ReadonlyArray<Record<string, unknown>>; triggerMore?: boolean;
  instanceRepo?: string; pageSize?: number; malformedInventory?: boolean;
  returnedProjectId?: string; inventoryFailure?: boolean;
  projectEnvironments?: readonly string[]; environmentPageSize?: number;
  malformedEnvironmentInventory?: boolean; environmentInventoryFailure?: boolean;
  productionAutoDeploy?: boolean; productionCanEnable?: boolean; productionConfigSource?: Record<string, unknown>;
  hideDisabledTrigger?: boolean; loseUpdateReply?: boolean; ignoreUpdate?: boolean; denyStatus?: boolean;
  afterUpdate?: (instance: { id: string }) => void;
  loseReleaseReply?: boolean; releaseStatuses?: string[]; releaseReceipt?: Record<string, unknown>;
  rejectCommit?: boolean; releaseErrorEnvelope?: { body: Record<string, unknown>; status?: number };
} = {}) {
  const instances = [securityId, ...(options.siblings === false ? [] : [productionId])].map(environmentId => ({
    id: `${serviceId}-${environmentId}`, serviceId, environmentId, deletedAt: null,
    source: environmentId === productionId ? { repo: 'owner/sequence' } : { repo: options.instanceRepo ?? null },
    domains: { serviceDomains: [], customDomains: [] }, activeDeployments: [],
  }));
  const triggers = options.triggers ?? [trigger()];
  const autoDeploy = new Map([[productionId, options.productionAutoDeploy ?? true], [securityId, true]]);
  const visibleTriggers = () => triggers.filter(row => !options.hideDisabledTrigger || autoDeploy.get(String(row.environmentId)));
  const providerEnvironment = (id: string) => ({
    id, name: id === securityId ? 'security' : 'production', projectId, deletedAt: null,
    config: id === productionId && options.productionConfigSource
      ? { services: { [serviceId]: { source: options.productionConfigSource } } } : {},
  });
  const service = {
    id: serviceId, name: 'web', projectId: options.returnedProjectId ?? projectId, deletedAt: null,
    repoTriggers: () => connection(visibleTriggers(), options.triggerMore),
    serviceInstances: ({ after }: { after?: string }) => {
      if (options.inventoryFailure) throw new Error('Synthetic inventory failure');
      const start = after ? Number(after) : 0;
      const end = Math.min(start + (options.pageSize ?? instances.length), instances.length);
      return {
        edges: instances.slice(start, end).map(node => ({ node })),
        pageInfo: options.malformedInventory ? null : { hasNextPage: end < instances.length, endCursor: end < instances.length ? String(end) : null },
      };
    },
  };
  const mutations: string[] = [];
  const requests: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const errors: string[] = [];
  const releaseReads: string[] = [];
  const rootValue = {
    project: () => ({
      id: projectId, name: 'source-contract',
      environments: ({ after }: { after?: string }) => {
        if (options.environmentInventoryFailure) throw new Error('Synthetic project environment inventory failure');
        const environments = options.projectEnvironments ?? [securityId, productionId];
        const start = after ? Number(after) : 0;
        const end = Math.min(start + (options.environmentPageSize ?? environments.length), environments.length);
        return { edges: environments.slice(start, end).map(id => ({ node: providerEnvironment(id) })),
          pageInfo: options.malformedEnvironmentInventory ? null : { hasNextPage: end < environments.length, endCursor: end < environments.length ? String(end) : null } };
      },
      services: connection([service]), buckets: connection([]), plugins: connection([]),
    }),
    service: () => service,
    environment: ({ id }: { id: string }) => [productionId, securityId].includes(id) ? providerEnvironment(id) : null,
    serviceInstance: ({ environmentId }: { environmentId: string }) => instances.find(instance => instance.environmentId === environmentId),
    deploymentTriggers: (target: typeof scope & { serviceId: string }) => connection(
      visibleTriggers().filter(row => row.environmentId === target.environmentId && row.serviceId === target.serviceId && row.projectId === target.projectId),
      options.triggerMore,
    ),
    serviceInstanceAutoDeployStatus: (target: typeof scope & { serviceId: string }) => {
      if (options.denyStatus || target.projectId !== projectId || target.serviceId !== serviceId || !autoDeploy.has(target.environmentId)) {
        throw new Error('Synthetic status unavailable');
      }
      return { enabled: autoDeploy.get(target.environmentId), canEnable: target.environmentId !== productionId || options.productionCanEnable !== false };
    },
    serviceInstanceAutoDeployUpdate: ({ input }: { input: typeof scope & { serviceId: string; enabled: boolean } }) => {
      mutations.push('serviceInstanceAutoDeployUpdate');
      if (input.projectId !== projectId || input.serviceId !== serviceId || !autoDeploy.has(input.environmentId)) throw new Error('Invalid target');
      if (!options.ignoreUpdate) autoDeploy.set(input.environmentId, input.enabled);
      const instance = instances.find(row => row.environmentId === input.environmentId);
      if (!instance) throw new Error('Missing service instance');
      options.afterUpdate?.(instance);
      return { enabled: input.enabled };
    },
    serviceInstanceDeployV2: (args: { serviceId: string; environmentId: string; commitSha: string }) => {
      mutations.push('serviceInstanceDeployV2');
      expect(args).toEqual({ serviceId, environmentId: productionId, commitSha: releaseSha });
      if (options.rejectCommit) throw new Error('Commit not found');
      return releaseId;
    },
    deployment: ({ id }: { id: string }) => {
      releaseReads.push(id);
      if (id !== releaseId) throw new Error('Unknown deployment');
      const status = options.releaseStatuses?.shift() ?? 'SUCCESS';
      return { id: releaseId, projectId, environmentId: productionId, serviceId,
        meta: { commitHash: releaseSha }, status, deploymentStopped: false, ...options.releaseReceipt };
    },
    variables: () => ({}),
    variablesForServiceDeployment: () => ({}),
    serviceConnect: () => { mutations.push('serviceConnect'); return { id: serviceId }; },
    serviceDisconnect: () => { mutations.push('serviceDisconnect'); return { id: serviceId }; },
    serviceDelete: () => { mutations.push('serviceDelete'); return true; },
  };
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    requests.push(request);
    const document = parse(request.query);
    expect(validate(schema, document)).toEqual([]);
    const result = await execute({ schema, document, variableValues: request.variables, rootValue });
    errors.push(...(result.errors ?? []).map(error => error.message));
    if (options.loseUpdateReply && request.query.includes('serviceInstanceAutoDeployUpdate')) throw new TypeError('Synthetic lost mutation reply');
    if (options.loseReleaseReply && request.query.includes('serviceInstanceDeployV2')) throw new TypeError('Synthetic lost dispatch acknowledgement');
    if (options.releaseErrorEnvelope && request.query.includes('serviceInstanceDeployV2')) {
      return Response.json(options.releaseErrorEnvelope.body, { status: options.releaseErrorEnvelope.status ?? 200 });
    }
    return Response.json(result);
  }));
  const adapter = new RailwayAdapter();
  await adapter.connect({ apiToken: 'synthetic-source-contract-token' });
  const environment: Environment = {
    id: 'local-security', projectId: 'local-project', name: 'security',
    platformBindings: { ...scope, services: { web: { serviceId } } },
    createdAt: new Date(), updatedAt: new Date(),
  };
  const production: Environment = {
    ...environment, id: 'local-production', name: 'production',
    platformBindings: { projectId, environmentId: productionId, services: { web: { serviceId, source: { repo: 'owner/sequence', branch: 'main' } } } },
  };
  return { adapter, environment, production, autoDeploy, mutations, requests, errors, releaseReads };
}

afterEach(() => vi.unstubAllGlobals());

describe('Railway shared Service source boundaries', () => {
  it('does not attribute the production trigger to an empty security instance', async () => {
    const state = await fixture();
    const result = await state.adapter.observe(state.environment);
    expect(result.services[0]).toMatchObject({ name: 'web', sourceState: 'disconnected' });
    expect(result.services[0].source).toBeUndefined();
    expect(state.errors).toEqual([]);
    expect(state.mutations).toEqual([]);
  });

  it('selects only the exact target trigger even when the production trigger comes first', async () => {
    const state = await fixture({ triggers: [trigger(), trigger(securityId)] });
    const result = await state.adapter.observe(state.environment);
    expect(result.services[0]).toMatchObject({ sourceState: 'connected', source: { repo: 'owner/sequence', branch: 'security' } });
    expect(state.errors).toEqual([]);
  });

  it.each([
    ['wrong project', { triggers: [{ ...trigger(securityId), projectId: 'other-project' }] }],
    ['wrong service', { triggers: [{ ...trigger(securityId), serviceId: 'other-service' }] }],
    ['missing service', { triggers: [{ ...trigger(securityId), serviceId: null }] }],
    ['incomplete inventory', { triggerMore: true }],
    ['ambiguous target', { triggers: [trigger(securityId), { ...trigger(securityId), id: 'second-trigger', branch: 'other' }] }],
    ['conflicting instance source', { instanceRepo: 'owner/another', triggers: [trigger(securityId)] }],
  ] as const)('keeps %s source evidence unknown and non-actionable', async (_label, options) => {
    const state = await fixture(options);
    const result = await state.adapter.observe(state.environment);
    expect(result.services[0].sourceState).toBe('unknown');
    expect(result.services[0].source).toBeUndefined();
    expect(result.partial).toBe(true);
    expect(state.mutations).toEqual([]);
  });

  it.each(['connect', 'disconnect'] as const)('blocks global %s when a sibling instance is on a later inventory page', async action => {
    const state = await fixture({ pageSize: 1 });
    const receipt = action === 'connect'
      ? await state.adapter.connectServiceToRepo({ serviceId, ...scope, repo: 'owner/sequence', branch: 'security' })
      : await state.adapter.disconnectDeploySource({ serviceId, ...scope });
    expect(receipt.success).toBe(false);
    expect(state.mutations).toEqual([]);
    expect(state.requests.some(request => request.variables.after === '1')).toBe(true);
    expect(state.errors).toEqual([]);
  });

  it('accepts a connect to the source a shared instance already has, without a global write', async () => {
    const state = await fixture({ triggers: [trigger(), trigger(securityId)], instanceRepo: 'owner/sequence' });
    const receipt = await state.adapter.connectServiceToRepo({ serviceId, ...scope, repo: 'owner/sequence', branch: 'security' });
    expect(receipt).toMatchObject({ success: true, data: { repo: 'owner/sequence', branch: 'security' } });
    expect(state.mutations).toEqual([]);
    expect(state.errors).toEqual([]);
  });

  it.each([
    ['another branch', { repo: 'owner/sequence', branch: 'main' }],
    ['another repository', { repo: 'owner/another', branch: 'security' }],
  ] as const)('still blocks a connect of a shared instance to %s', async (_label, wanted) => {
    const state = await fixture({ triggers: [trigger(), trigger(securityId)], instanceRepo: 'owner/sequence' });
    expect((await state.adapter.connectServiceToRepo({ serviceId, ...scope, ...wanted })).success).toBe(false);
    expect(state.mutations).toEqual([]);
  });

  it.each(['connect', 'disconnect'] as const)('allows global %s only for the exact sole instance', async action => {
    const state = await fixture({ siblings: false, triggers: [], projectEnvironments: [securityId] });
    const receipt = action === 'connect'
      ? await state.adapter.connectServiceToRepo({ serviceId, ...scope, repo: 'owner/sequence', branch: 'security' })
      : await state.adapter.disconnectDeploySource({ serviceId, ...scope });
    expect(receipt.success).toBe(true);
    expect(state.mutations).toEqual([action === 'connect' ? 'serviceConnect' : 'serviceDisconnect']);
    expect(state.errors).toEqual([]);
  });

  it.each(['connect', 'disconnect'] as const)('blocks global %s when another project environment has no service instance', async action => {
    // The CLI says matching *project* environments. Its contract does not
    // promise exclusion of empty environments, so a sole instance is not proof
    // that a global source mutation has only the reviewed environment's effect.
    const state = await fixture({ siblings: false, triggers: [], environmentPageSize: 1 });
    const receipt = action === 'connect'
      ? await state.adapter.connectServiceToRepo({ serviceId, ...scope, repo: 'owner/sequence', branch: 'security' })
      : await state.adapter.disconnectDeploySource({ serviceId, ...scope });
    expect(receipt.success).toBe(false);
    expect(state.mutations).toEqual([]);
    expect(state.requests.some(request => request.query.includes('project') && request.variables.after === '1')).toBe(true);
    expect(state.errors).toEqual([]);
  });

  it.each([
    ['partial', { malformedEnvironmentInventory: true }],
    ['failed', { environmentInventoryFailure: true }],
    ['duplicate', { projectEnvironments: [securityId, securityId] }],
    ['wrong target', { projectEnvironments: [productionId] }],
  ] as const)('blocks global source changes when project environments are %s', async (_label, options) => {
    const state = await fixture({ siblings: false, triggers: [], ...options });
    expect((await state.adapter.disconnectDeploySource({ serviceId, ...scope })).success).toBe(false);
    expect(state.mutations).toEqual([]);
  });

  it.each([
    ['wrong project', { returnedProjectId: 'other-project' }, scope],
    ['wrong target environment', {}, { ...scope, environmentId: 'other-environment' }],
    ['partial inventory', { malformedInventory: true }, scope],
    ['failed inventory', { inventoryFailure: true }, scope],
    ['missing caller scope', {}, {}],
  ] as const)('blocks source mutation for %s', async (_label, options, target) => {
    const state = await fixture({ ...options, siblings: false, triggers: [] });
    expect((await state.adapter.disconnectDeploySource({ serviceId, ...target })).success).toBe(false);
    expect(state.mutations).toEqual([]);
  });

  it('retains the existing prohibition on deleting a sibling-shared service', async () => {
    const state = await fixture({ pageSize: 1 });
    expect(await state.adapter.deleteService(serviceId, { scope: 'environment', ...scope }, { allowMutation: true }))
      .toMatchObject({ success: false });
    expect(state.mutations).toEqual([]);
    expect(state.errors).toEqual([]);
  });

  it('keeps import inspection sources on their actual instance, without a mixed-parent fallback', async () => {
    const state = await fixture();
    const result = await inspectRailwayProject(state.adapter, projectId, { includeEnvVarNames: false });
    expect(result?.services[0]).toMatchObject({
      repo: null, branch: null,
      instancesByEnv: {
        [productionId]: { sourceState: 'connected', source: { repo: 'owner/sequence', branch: 'main' } },
        [securityId]: { sourceState: 'disconnected' },
      },
    });
    expect(result?.services[0].instancesByEnv[securityId]).not.toHaveProperty('source');
    expect(state.errors).toEqual([]);
    expect(state.mutations).toEqual([]);
  });
});

// The pinned Railway schema scopes both setting operations to project,
// environment and service. https://docs.railway.com/deployments/github-autodeploys
// documents that disabling preserves manual deployment from the connected branch.
// The pinned CLI's src/controllers/config/environment.rs defines services[id].source.repo/branch
// in the opaque EnvironmentConfig scalar. Trigger visibility after disabling and
// transport failure modes here are synthetic cases, not recorded Railway behavior.
describe('GitHub autodeploy on a shared Railway service', () => {
  const target = { projectId, environmentId: productionId, serviceId };
  const source = { repo: 'owner/sequence', branch: 'main' };
  const disable = { ...target, ...source, enabled: false };

  it('disables only production while retaining its linked main branch and the sibling push trigger', async () => {
    const f = await fixture({
      triggers: [trigger(securityId), trigger()], instanceRepo: source.repo,
      productionConfigSource: source, hideDisabledTrigger: true,
    });
    expect((await f.adapter.observe(f.production)).services[0]).toMatchObject({ source, autoDeployEnabled: true });
    expect(await f.adapter.setServiceAutoDeploy(disable)).toMatchObject({ success: true });
    expect((await f.adapter.observe(f.production)).services[0]).toMatchObject({ sourceState: 'connected', source, autoDeployEnabled: false });
    expect((await f.adapter.observe(f.environment)).services[0]).toMatchObject({
      source: { repo: source.repo, branch: 'security' }, autoDeployEnabled: true,
    });
    expect(f.autoDeploy).toEqual(new Map([[productionId, false], [securityId, true]]));
    expect(f.mutations).toEqual(['serviceInstanceAutoDeployUpdate']);
    expect(f.errors).toEqual([]);
  });

  it('verifies a pause when Railway removes the only branch evidence without authorizing another write', async () => {
    const f = await fixture({ hideDisabledTrigger: true, loseUpdateReply: true });
    expect(await f.adapter.setServiceAutoDeploy(disable)).toMatchObject({ success: true });
    const observed = (await f.adapter.observe(f.production)).services[0];
    expect(observed.source).toEqual({ repo: source.repo });
    expect(observed.autoDeployEnabled).toBe(false);
    expect(await f.adapter.setServiceAutoDeploy({ ...disable, enabled: true })).toMatchObject({ success: false });
    expect(await f.adapter.releaseNativeCommit({ ...target, ...source, commitSha: releaseSha })).toMatchObject({ status: 'blocked' });
    expect(f.mutations).toEqual(['serviceInstanceAutoDeployUpdate']);
    expect(f.errors).toEqual([]);
  });

  it('recovers a lost write reply by readback and avoids another write on retry', async () => {
    const f = await fixture({ loseUpdateReply: true, productionCanEnable: false });
    expect(await f.adapter.setServiceAutoDeploy(disable)).toMatchObject({ success: true });
    expect(await f.adapter.setServiceAutoDeploy(disable)).toMatchObject({ success: true });
    expect(f.mutations).toEqual(['serviceInstanceAutoDeployUpdate']);
    expect(f.autoDeploy.get(productionId)).toBe(false);
    expect(f.errors).toEqual([]);
  });

  it('restores push deployment only on the selected linked branch when enabling is available', async () => {
    const f = await fixture({ productionAutoDeploy: false });
    expect(await f.adapter.setServiceAutoDeploy({ ...disable, repo: 'https://github.com/Owner/Sequence.git', enabled: true })).toMatchObject({ success: true });
    expect(f.mutations).toEqual(['serviceInstanceAutoDeployUpdate']);
    expect(f.autoDeploy.get(productionId)).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it.each([
    ['stale repo', {}, { repo: 'owner/other' }],
    ['stale branch', {}, { branch: 'old' }],
    ['wrong parent project', { returnedProjectId: 'other-project' }, {}],
    ['wrong environment', {}, { environmentId: 'missing' }],
    ['unverified status', { denyStatus: true }, {}],
    ['incomplete trigger evidence', { triggerMore: true }, {}],
    ['conflicting configured branch', { productionConfigSource: { ...source, branch: 'other' } }, {}],
    ['conflicting configured repository', { productionConfigSource: { ...source, repo: 'owner/other' } }, {}],
    ['unavailable enabling', { productionAutoDeploy: false, productionCanEnable: false }, { enabled: true }],
  ] as const)('blocks %s at the write boundary', async (_label, options, override) => {
    const f = await fixture(options);
    expect(await f.adapter.setServiceAutoDeploy({ ...disable, ...override })).toMatchObject({ success: false });
    expect(f.mutations).toEqual([]);
  });

  it('keeps a cached branch and a sibling trigger from proving a production setting or authorizing a write', async () => {
    const f = await fixture({ triggers: [trigger(securityId)] });
    const observed = (await f.adapter.observe(f.production)).services[0];
    expect(observed.source).toEqual(source);
    expect(observed.autoDeployEnabled).toBeUndefined();
    expect(await f.adapter.setServiceAutoDeploy(disable)).toMatchObject({ success: false });
    expect(f.mutations).toEqual([]);
  });

  it('requires the setting and the same linked branch on readback, even after acknowledgement', async () => {
    const replaced = await fixture({ hideDisabledTrigger: true, afterUpdate: instance => { instance.id = 'replacement-instance'; } });
    expect(await replaced.adapter.setServiceAutoDeploy(disable)).toMatchObject({ success: false });
    expect(replaced.mutations).toEqual(['serviceInstanceAutoDeployUpdate']);
    const unchanged = await fixture({ ignoreUpdate: true });
    expect(await unchanged.adapter.setServiceAutoDeploy(disable)).toMatchObject({ success: false });
    expect(unchanged.mutations).toEqual(['serviceInstanceAutoDeployUpdate']);
    const changed = trigger();
    const switched = await fixture({ triggers: [changed], afterUpdate: () => { changed.branch = 'another'; } });
    expect(await switched.adapter.setServiceAutoDeploy(disable)).toMatchObject({ success: false });
    expect(switched.mutations).toEqual(['serviceInstanceAutoDeployUpdate']);
  });
});

// manage-services.md and manage-deployments.md under test/provider-contracts/railway/database-initialization
// document serviceInstanceDeployV2(commitSha) and deployment(id). Railway CLI
// f60f3a77b980c47f1136909fbd9a443e29a2b95f, src/commands/mcp/handler.rs:839–850
// reads Deployment.meta.commitHash. The SDL itself leaves DeploymentMeta opaque.
describe('Railway explicit native commit release', () => {
  const request = { projectId, environmentId: productionId, serviceId, repo: 'owner/sequence', branch: 'main', commitSha: releaseSha };

  it('preflights each release target without writing and checks it again just before dispatch', async () => {
    const f = await fixture({ productionAutoDeploy: false });
    expect(await f.adapter.verifyNativeCommitTarget(request)).toBeUndefined();
    expect(await f.adapter.verifyNativeCommitTarget({ ...request, environmentId: securityId })).toEqual(expect.any(String));
    f.autoDeploy.set(productionId, true);
    expect(await f.adapter.releaseNativeCommit(request)).toMatchObject({ status: 'blocked' });
    expect(f.mutations).toEqual([]);
  });

  it('persists the specific dispatch receipt before polling and verifies its successful exact commit', async () => {
    const f = await fixture({ productionAutoDeploy: false, releaseStatuses: ['BUILDING', 'SUCCESS'] });
    const onAccepted = vi.fn(async (id: string) => {
      expect(id).toBe(releaseId);
      expect(f.releaseReads).toEqual([]);
    });
    vi.useFakeTimers();
    try {
      const pending = f.adapter.releaseNativeCommit(request, onAccepted);
      await vi.waitFor(() => expect(f.releaseReads).toEqual([releaseId]));
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ status: 'released', deploymentId: releaseId });
    } finally { vi.useRealTimers(); }
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(f.releaseReads).toEqual([releaseId, releaseId]);
    expect(f.mutations).toEqual(['serviceInstanceDeployV2']);
    expect(f.errors).toEqual([]);
  });

  it.each([
    ['unverified commit', {}, { commitSha: 'main' }],
    ['pushes still deploy', { productionAutoDeploy: true }, {}],
    ['scope changed', { returnedProjectId: 'other-project' }, {}],
    ['source changed', {}, { branch: 'another' }],
    ['branch only in cached bindings', { triggers: [trigger(securityId)] }, {}],
  ] as const)('blocks when %s without creating a deployment', async (_label, options, override) => {
    const f = await fixture({ productionAutoDeploy: false, ...options });
    expect(await f.adapter.releaseNativeCommit({ ...request, ...override })).toMatchObject({ status: 'blocked' });
    expect(f.mutations).toEqual([]);
    expect(f.releaseReads).toEqual([]);
  });

  it('leaves a lost dispatch acknowledgement unknown without redispatch or latest-service fallback', async () => {
    const f = await fixture({ productionAutoDeploy: false, loseReleaseReply: true });
    const result = await f.adapter.releaseNativeCommit(request);
    expect(result.status).toBe('unknown');
    expect(result.deploymentId).toBeUndefined();
    expect(f.releaseReads).toEqual([]);
    expect(f.mutations).toEqual(['serviceInstanceDeployV2']);
  });

  it('records the documented commit rejection as blocked and can release after Railway sees the commit', async () => {
    const options = { productionAutoDeploy: false, rejectCommit: true };
    const f = await fixture(options);
    const onAccepted = vi.fn();
    const rejected = await f.adapter.releaseNativeCommit(request, onAccepted);
    expect(rejected.status).toBe('blocked');
    expect(rejected.deploymentId).toBeUndefined();
    expect(onAccepted).not.toHaveBeenCalled();
    expect(f.releaseReads).toEqual([]);
    options.rejectCommit = false;
    expect(await f.adapter.releaseNativeCommit(request, onAccepted)).toMatchObject({ status: 'released', deploymentId: releaseId });
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  const commitError = { message: 'Commit not found', path: ['serviceInstanceDeployV2'] };
  it.each([
    ['missing data', { body: { errors: [commitError] } }],
    ['partial deployment ID', { body: { data: { serviceInstanceDeployV2: releaseId }, errors: [commitError] } }],
    ['incorrect operation', { body: { data: null, errors: [{ ...commitError, path: ['deployment'] }] } }],
    ['missing operation', { body: { data: null, errors: [{ message: commitError.message }] } }],
    ['another error', { body: { data: null, errors: [commitError, { message: 'private-provider-data' }] } }],
    ['server failure', { body: { data: null, errors: [commitError] }, status: 503 }],
    ['conflicting error code', { body: { data: null, errors: [{ ...commitError, extensions: { code: 'INTERNAL_SERVER_ERROR' } }] } }],
  ] as const)('keeps a commit error with %s uncertain', async (_label, releaseErrorEnvelope) => {
    const f = await fixture({ productionAutoDeploy: false, releaseErrorEnvelope });
    const result = await f.adapter.releaseNativeCommit(request);
    expect(result.status).toBe('unknown');
    expect(result.message).not.toContain('private-provider-data');
    expect(f.releaseReads).toEqual([]);
    expect(f.mutations).toEqual(['serviceInstanceDeployV2']);
  });

  it.each([
    ['wrong receipt', { id: 'another' }, 'unknown'],
    ['wrong environment', { environmentId: securityId }, 'unknown'],
    ['wrong service', { serviceId: 'other' }, 'unknown'],
    ['wrong project', { projectId: 'another' }, 'unknown'],
    ['wrong commit', { meta: { commitHash: 'b'.repeat(40) } }, 'unknown'],
    ['missing commit', { meta: {} }, 'unknown'],
    ['stopped', { deploymentStopped: true }, 'unknown'],
    ['failed exact commit', { status: 'FAILED' }, 'failed'],
  ] as const)('preserves %s when checking a previously acknowledged ID', async (_label, releaseReceipt, expected) => {
    const f = await fixture({ releaseReceipt });
    const result = await f.adapter.observeNativeCommitRelease({ ...request, deploymentId: releaseId });
    expect(result).toMatchObject({ status: expected, deploymentId: releaseId });
    expect(f.mutations).toEqual([]);
    expect(f.releaseReads).toEqual([releaseId]);
  });

  it('keeps an acknowledged ID if persistence fails and can resume verification without another dispatch', async () => {
    const f = await fixture({ productionAutoDeploy: false });
    expect(await f.adapter.releaseNativeCommit(request, async () => { throw new Error('Storage unavailable'); }))
      .toMatchObject({ status: 'unknown', deploymentId: releaseId });
    expect(f.releaseReads).toEqual([]);
    expect(await f.adapter.observeNativeCommitRelease({ ...request, deploymentId: releaseId }))
      .toMatchObject({ status: 'released', deploymentId: releaseId });
    expect(f.mutations).toEqual(['serviceInstanceDeployV2']);
  });
});
