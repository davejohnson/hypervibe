import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import * as backend from '../../adapters/providers/aws/tofu/aws-engine.backend.js';
import * as setup from '../../adapters/providers/aws/aws-setup.client.js';
import * as shared from '../engine-shared.js';
import * as awsEngine from '../infrastructure-engine-aws.js';
import * as awsRelease from '../../adapters/providers/aws/aws-release.client.js';
import { createCommandContext } from '../context.js';

// Observed live on 2026-11-30 (AWS, us-west-2): after a release from one computer, a second computer whose record
// still named the earlier image planned to replace the worker's and the scheduled job's task definitions.
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-aws-running-image-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => { vi.restoreAllMocks(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const accountId = '111122223333', region = 'us-west-2';
const registry = `${accountId}.dkr.ecr.${region}.amazonaws.com/hv-image-app-testing`;
const recorded = `${registry}@sha256:${'a'.repeat(64)}`, released = `${registry}@sha256:${'b'.repeat(64)}`;

async function planned(read: Awaited<ReturnType<typeof awsRelease.awsLatestTaskImages>>) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'image-app', defaultPlatform: 'aws' });
  ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: { aws: { imageUri: recorded, imageHasDockerfile: true } } });
  const connection = ctx.repos.connections.create({ provider: 'aws', scope: project.name, credentialsEncrypted: getSecretStore().encryptObject({ accountId, region,
    roleArn: `arn:aws:iam::${accountId}:role/hypervibe/hypervibe-deploy`, accessKeyId: 'LOCALACCESSKEY1234', secretAccessKey: 'private-local-secret-32-characters' }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  vi.spyOn(backend, 'awsEngineAuthentication').mockResolvedValue({ env: {}, redact: [] });
  vi.spyOn(setup, 'awsAccessCurrent').mockResolvedValue('current');
  const reads = vi.spyOn(awsRelease, 'awsLatestTaskImages').mockResolvedValue(read);
  const plan = vi.fn(async (_: { configuration: { files: Record<string, unknown> } }) => ({ ok: true, blockers: [], actions: [] }));
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu' },
    services: { worker: { workloadKind: 'worker', startCommand: 'node worker.js', public: false }, nightly: { workloadKind: 'cron', startCommand: 'node job.js', cronSchedule: '0 3 * * *', public: false },
      later: { workloadKind: 'worker', startCommand: 'node later.js', public: false } } } } });
  const result = await awsEngine.planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: 'testing' });
  const configuration = JSON.stringify(plan.mock.calls.map(call => call[0]));
  const images = [released, recorded].flatMap(image => Array.from({ length: configuration.split(image).length - 1 }, () => image));
  return { result, images, families: reads.mock.calls[0]?.[1] };
}

it('plans each existing task with the image AWS reports, and a task that does not exist yet with the recorded one', async () => {
  const { result, images, families } = await planned({ images: { 'hv-image-app-testing-worker': released, 'hv-image-app-testing-nightly': released } });
  expect(result, JSON.stringify(result)).toHaveProperty('actions');
  expect(families?.sort()).toEqual(['hv-image-app-testing-later', 'hv-image-app-testing-nightly', 'hv-image-app-testing-worker']);
  expect(images.filter(image => image === released)).toHaveLength(2);
  expect(images.filter(image => image === recorded)).toHaveLength(1);
});

it('stops the plan when AWS cannot say what a task is running, and never falls back to the record', async () => {
  const { result, images } = await planned({ unknown: 'AWS could not read the current image of the task hv-image-app-testing-worker. Check the AWS connection and plan again.' });
  expect(result).toEqual({ blocked: [expect.stringContaining('could not read the current image')] });
  expect(images).toEqual([]);
});
