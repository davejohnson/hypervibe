import { afterEach, expect, it, vi } from 'vitest';
import * as ops from '../../adapters/providers/azure/azure-ops.client.js';
import * as release from '../../adapters/providers/azure/azure-release.client.js';
import { ensureAzureImageRecord, lacksAzureImageRecord, readAzureImageRecord } from '../azure-image-record.js';
import { azureResourceName } from '../infrastructure-engine-azure.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

afterEach(() => { vi.restoreAllMocks(); });

const registry = 'hvtest.azurecr.io';
const image = (char: string) => `${registry}/app@sha256:${char.repeat(64)}`;
const services = projectSpecSchema.parse({ version: 1, project: 'app', environments: { live: { hosting: { provider: 'azure', engine: 'opentofu' }, services: {
  web: { workloadKind: 'web', healthCheckPath: '/health' }, worker: { workloadKind: 'worker', startCommand: 'node worker.js', public: false } } } } }).environments.live!.services;
const context = (azure: Record<string, unknown> = { kind: 'opentofu', buildRegistry: { loginServer: registry } }) => ({
  tokens: {}, connection: { subscriptionId: 'sub', resourceGroup: 'group' }, prefix: 'hv-app-live', legacyNames: false,
  environment: { id: 'env', platformBindings: { azure, services: {} } } }) as never;
const bound = { web: { serviceId: `/subscriptions/sub/resourceGroups/group/providers/Microsoft.App/containerApps/${azureResourceName('hv-app-live', 'web', false)}`, workloadKind: 'web', resourceType: 'container-app', region: 'westus2' } };
/** What each workload runs, by the end of its Azure resource name; undefined is "does not exist". */
function azure(running: Record<string, string | undefined | 'error'>, health: 'verified' | 'absent' | 'unknown' = 'verified') {
  vi.spyOn(ops, 'azureRest').mockImplementation(async (_tokens, _scope, _method, url) => {
    const name = Object.keys(running).find(key => String(url).split('?')[0]!.endsWith('-' + key))!;
    if (running[name] === 'error') throw new Error('denied');
    return running[name] ? { status: 200, body: { properties: { template: { containers: [{ name: 'app', image: running[name] }] } } } } : { status: 404, body: {} };
  });
  return vi.spyOn(release, 'inspectAzureWorkloadImage').mockResolvedValue(health);
}

it('rebuilds the record when every existing workload is verified on one image', async () => {
  const inspect = azure({ web: image('a'), worker: image('a') });
  expect(await readAzureImageRecord(context(), services)).toEqual({ image: image('a'), imageEvidence: 'release' });
  expect(inspect).toHaveBeenCalledTimes(2);
});

it('counts only the workloads that exist', async () => {
  azure({ web: image('a'), worker: undefined });
  expect(await readAzureImageRecord(context(), services)).toEqual({ image: image('a'), imageEvidence: 'release' });
});

it('has nothing to rebuild when no workload exists yet', async () => {
  azure({ web: undefined, worker: undefined });
  expect(await readAzureImageRecord(context(), services)).toBeUndefined();
});

it.each([
  ['the workloads run different images', () => azure({ web: image('a'), worker: image('b') }), /different images/],
  ['Azure cannot be read', () => azure({ web: 'error', worker: image('a') }), /could not confirm the running image of web/],
  ['a workload is not healthy on its image', () => azure({ web: image('a'), worker: image('a') }, 'unknown'), /did not confirm that web is healthy/],
  ['the image is from another registry', () => azure({ web: 'other.azurecr.io/app@sha256:' + 'a'.repeat(64), worker: 'other.azurecr.io/app@sha256:' + 'a'.repeat(64) }), /outside this environment's registry/],
])('reports unknown, never absent, when %s', async (_, arrange, message) => {
  arrange();
  expect(await readAzureImageRecord(context(), services)).toEqual({ unknown: expect.stringMatching(message) });
});

it('saves the rebuilt record, and leaves a computer that has one alone', async () => {
  azure({ web: image('a'), worker: image('a') });
  const missing = context({ kind: 'opentofu', buildRegistry: { loginServer: registry } });
  (missing as { environment: { platformBindings: { services: unknown } } }).environment.platformBindings.services = bound;
  const update = vi.fn((_: string, bindings: Record<string, unknown>) => ({ id: 'env', platformBindings: bindings }) as never);
  expect(await ensureAzureImageRecord(update, missing, services)).toBeUndefined();
  expect(update).toHaveBeenCalledWith('env', { azure: { kind: 'opentofu', buildRegistry: { loginServer: registry }, image: image('a'), imageEvidence: 'release' } });
  const present = context({ kind: 'opentofu', image: image('b') });
  (present as { environment: { platformBindings: { services: unknown } } }).environment.platformBindings.services = bound;
  expect(await ensureAzureImageRecord(update, present, services)).toBeUndefined();
  expect(update).toHaveBeenCalledTimes(1);
});

it('asks whenever an applied environment has no recorded image', () => {
  const environment = (azureBinding: Record<string, unknown>, bound: Record<string, unknown> = { web: {} }) => ({ platformBindings: { azure: azureBinding, services: bound } }) as never;
  expect(lacksAzureImageRecord(environment({ kind: 'opentofu' }))).toBe(true);
  expect(lacksAzureImageRecord(environment({ kind: 'opentofu', image: image('a') }))).toBe(false);
  // Saved service bindings are not required: an apply can create workloads and fail before saving them.
  expect(lacksAzureImageRecord(environment({ kind: 'opentofu' }, {}))).toBe(true);
  expect(lacksAzureImageRecord(environment({}))).toBe(false);
  expect(lacksAzureImageRecord(environment({ kind: 'opentofu', tornDownAt: '2026-12-01T00:00:00.000Z' }))).toBe(false);
});
