import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import * as localRepository from '../local-repository.js';
import { createCommandContext } from '../context.js';

// Observed live on 2026-12-01 (AWS, us-west-2). A web service whose first creation failed, and a scheduled job
// added by a plan, were both created from the image of the last release. Neither could start when its code was
// newer than that release, and a release was refused while the web service was missing.
let directory: string, head: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-aws-new-workload-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  const git = (...args: string[]) => execFileSync('git', ['-C', directory, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(path.join(directory, 'job.js'), '');
  git('add', 'job.js'); git('commit', '-qm', 'job');
  head = git('rev-parse', 'HEAD').trim();
});
afterEach(() => { vi.restoreAllMocks(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const accountId = '111122223333', region = 'us-west-2';
const registry = `${accountId}.dkr.ecr.${region}.amazonaws.com/hv-image-app-testing`;
const releasedCommit = 'c'.repeat(40);
const service = (name: string) => `arn:aws:ecs:${region}:${accountId}:service/hv-image-app-testing/hv-image-app-testing-${name}`;

async function planned(options: { recordedCommit?: string; changes: Array<{ name: string; type: string }>; webUrl?: string; checkout?: boolean }) {
  const recorded = `${registry}:${awsRelease.awsImageTag(options.recordedCommit ?? releasedCommit)}`;
  const recordedWeb = `${registry}:${awsRelease.awsImageTag(options.recordedCommit ?? releasedCommit, true)}`;
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'image-app', defaultPlatform: 'aws' });
  ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: { aws: { imageUri: recorded, webImageUri: recordedWeb, imageHasDockerfile: true },
    services: { worker: { serviceId: service('worker'), workloadKind: 'worker', resourceType: 'ecs-service', region },
      web: { serviceId: service('web'), workloadKind: 'web', resourceType: 'ecs-express', region, ...(options.webUrl ? { url: options.webUrl } : {}) } } } });
  const connection = ctx.repos.connections.create({ provider: 'aws', scope: project.name, credentialsEncrypted: getSecretStore().encryptObject({ accountId, region,
    roleArn: `arn:aws:iam::${accountId}:role/hypervibe/hypervibe-deploy`, accessKeyId: 'LOCALACCESSKEY1234', secretAccessKey: 'private-local-secret-32-characters' }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  vi.spyOn(backend, 'awsEngineAuthentication').mockResolvedValue({ env: {}, redact: [] });
  vi.spyOn(setup, 'awsAccessCurrent').mockResolvedValue('current');
  vi.spyOn(localRepository, 'localRepositoryFor').mockReturnValue(options.checkout === false ? undefined : directory);
  vi.spyOn(awsRelease, 'awsLatestTaskImages').mockResolvedValue({ images: { 'hv-image-app-testing-worker': recorded } });
  const workloadPlans: string[] = [];
  const plan = vi.fn(async (input: { configuration: { files: Record<string, unknown> } }) => {
    const text = JSON.stringify(input.configuration.files);
    if (!text.includes('aws_ecs_task_definition')) return { ok: true, blockers: [], actions: [] };
    workloadPlans.push(text);
    return { ok: true, blockers: [], unmanagedDeletes: [], actions: options.changes.map(change => ({ id: 'service:' + change.name, type: change.type, reason: '', resource: { kind: 'service', name: change.name, provider: 'aws' } })) };
  });
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu' },
    services: { web: { workloadKind: 'web', startCommand: 'node web.js', public: true }, worker: { workloadKind: 'worker', startCommand: 'node worker.js', public: false },
      nightly: { workloadKind: 'cron', startCommand: 'node job.js', cronSchedule: '0 3 * * *', public: false } } } } });
  const result = await awsEngine.planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: 'testing' }) as { actions?: Array<{ id: string; type: string; dependsOn?: string[]; metadata?: Record<string, unknown> }>; warnings?: string[]; blocked?: string[] };
  const last = workloadPlans.at(-1) ?? '';
  const count = (image: string) => last.split(JSON.stringify(image).slice(1, -1)).length - 1;
  return { result, plans: workloadPlans.length, recorded, recordedWeb, count,
    fresh: `${registry}:${awsRelease.awsImageTag(head)}`, freshWeb: `${registry}:${awsRelease.awsImageTag(head, true)}`,
    environment: () => ctx.repos.environments.findByProjectAndName(project.id, 'testing')! };
}

it('builds this commit for a scheduled job the plan adds, and leaves every existing service on its own image', async () => {
  const { result, count, fresh, freshWeb, recorded, recordedWeb, environment } = await planned({ changes: [{ name: 'nightly', type: 'create' }, { name: 'worker', type: 'update' }], webUrl: 'https://web.example' });
  expect(result.blocked, JSON.stringify(result)).toBeUndefined();
  const build = result.actions!.find(action => action.id === 'build:image');
  expect(build?.metadata).toMatchObject({ commitSha: head, image: fresh, webImage: freshWeb, newWorkloads: ['nightly'] });
  expect(result.actions!.find(action => action.id === 'service:nightly')?.dependsOn).toContain('build:image');
  // The job starts from the new build. The worker and the web service keep what they run.
  expect([count(fresh), count(freshWeb), count(recorded), count(recordedWeb)]).toEqual([1, 0, 1, 1]);
  // Planning changes nothing in the record of what was released.
  expect(environment().platformBindings.aws).toMatchObject({ imageUri: recorded, webImageUri: recordedWeb });
});

it('builds this commit for a web service whose first creation failed', async () => {
  const { result, count, fresh, freshWeb, recordedWeb } = await planned({ changes: [{ name: 'web', type: 'replace' }] });
  expect(result.actions!.find(action => action.id === 'build:image')?.metadata).toMatchObject({ commitSha: head, newWorkloads: ['web'] });
  expect([count(freshWeb), count(recordedWeb), count(fresh)]).toEqual([1, 0, 0]);
});

it('does not build when a running web service is replaced, when the release is this commit, or when nothing new starts', async () => {
  const replaced = await planned({ changes: [{ name: 'web', type: 'replace' }], webUrl: 'https://web.example' });
  expect(replaced.result.actions!.some(action => action.id === 'build:image')).toBe(false);
  expect(replaced.plans).toBe(1);
  vi.restoreAllMocks(); SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(directory, 'second.db')).migrate();
  const same = await planned({ recordedCommit: head, changes: [{ name: 'nightly', type: 'create' }] });
  expect(same.result.actions!.some(action => action.id === 'build:image')).toBe(false);
  expect(same.result.warnings!.some(warning => warning.includes('nightly is new'))).toBe(false);
});

it('says what the new service starts from when there is no checkout to build', async () => {
  const { result } = await planned({ changes: [{ name: 'nightly', type: 'create' }], checkout: false });
  expect(result.actions!.some(action => action.id === 'build:image')).toBe(false);
  expect(result.warnings).toContainEqual(expect.stringContaining('nightly is new and starts from the image already released'));
});
