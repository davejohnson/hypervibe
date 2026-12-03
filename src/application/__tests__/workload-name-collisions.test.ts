import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema, type ServiceSpec } from '../../domain/spec/spec.schema.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-name-conflict-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => {
  SqliteAdapter.resetInstance(); vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true });
});

const worker = { workloadKind: 'worker', startCommand: 'node worker.js' } as const;
const onDemandWorker = { ...worker, onDemand: { pendingWorkQuery: 'SELECT count(*) FROM tasks', nextWorkAtQuery: 'SELECT min(due_at) FROM tasks' } };
const cron = { workloadKind: 'cron', startCommand: 'node schedule.js', cronSchedule: '0 3 * * *' } as const;
const longName = 'scheduled-reconciliation-worker-that-reports-the-following-operation';

async function preview(provider: 'aws' | 'azure', services: Record<string, ServiceSpec>, installed = false, secrets = {}) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'example' });
  const binding = installed ? ctx.repos.environments.create({ projectId: project.id, name: 'stage',
    platformBindings: { provider, [provider]: { kind: 'opentofu' } } }) : null;
  const needsDatabase = Object.values(services).some(service => service.onDemand);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, secrets, environments: { stage: { hosting: { provider },
    ...(needsDatabase && { database: { provider: provider === 'aws' ? 'rds' : 'azure-postgres', engine: 'postgres' } }), services } } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const result = await createCommandRegistry(ctx).execute('hv_plan', { project: project.id, env: 'stage', scope: 'infrastructure' });
  if (binding) expect(ctx.repos.environments.findById(binding.id)).toEqual(binding);
  return result;
}

it.each([
  ['aws', 'AWS task definition for "print_queue"', false],
  ['aws', 'AWS task definition for "print_queue"', true],
  ['azure', 'Azure Container App definition for "print_queue"', false],
  ['azure', 'Azure Container App definition for "print_queue"', true],
] as const)('refuses two on-demand workers on %s mapped to %s (installed=%s)', async (provider, target, installed) => {
  const result = await preview(provider, { 'print-queue': onDemandWorker, print_queue: onDemandWorker }, installed);
  expect(result).toMatchObject({ ok: false, error: { details: { blocked: [
    expect.stringContaining(`"print-queue" and "print_queue" would use the same ${target}. Rename`),
  ] } } });
});

it.each([
  ['aws', `ECS task family "${('hv-example-stage-' + longName).slice(0, 60)}"`],
  ['azure', `Azure Container App "${('hv-example-stage-' + longName).slice(0, 32).replace(/-$/, '')}"`],
] as const)('names the shared cloud resource before changing an older %s environment', async (provider, target) => {
  const result = await preview(provider, { [longName + '-one']: worker, [longName + '-two']: worker }, true);
  expect(result).toMatchObject({ ok: false, error: { details: { blocked: [
    expect.stringContaining(`"${longName}-one" and "${longName}-two" would use the same ${target}. Rename`),
  ] } } });
});

it.each(['print_queue_waker', 'print_queue_waker_next'])('protects a worker schedule from a cron named %s', async name => {
  const result = await preview('aws', { 'print-queue': onDemandWorker, [name]: cron });
  expect(result).toMatchObject({ ok: false, error: { details: { blocked: [
    expect.stringContaining(`"print-queue" and "${name}" would use the same AWS schedule definition for "${name}". Rename`),
  ] } } });
});

it.each(['aws', 'azure'] as const)('allows a public service and a job with independent resources on %s', async provider => {
  const result = await preview(provider, { 'print-queue': { workloadKind: 'web', public: true }, print_queue: cron }, true);
  expect(result).toMatchObject({ ok: false, error: { details: { blocked: [expect.stringMatching(/no (AWS|Azure) access yet/)] } } });
});

it('allows long names that fit separate Azure Container Apps on a new installation', async () => {
  const result = await preview('azure', { [longName + '-one']: worker, [longName + '-two']: worker });
  expect(result).toMatchObject({ ok: false, error: { details: { blocked: [expect.stringMatching(/no Azure access yet/)] } } });
});

it('protects the Azure identities of a named app and job even when their engine addresses are distinct', async () => {
  const services = { 'print--queue': worker, 'print-queue': cron };
  const secret = { ownership: 'delegated', principal: 'project owner', environments: ['stage'] };
  const result = await preview('azure', services, true, {
    WORKER_KEY: { ...secret, services: ['print--queue'] }, JOB_KEY: { ...secret, services: ['print-queue'] },
  });
  expect(result).toMatchObject({ ok: false, error: { details: { blocked: [
    expect.stringContaining('"print--queue" and "print-queue" would use the same Azure identity "hv-example-stage-print-queue-id". Rename'),
  ] } } });
});
