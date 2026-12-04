import { afterEach, expect, it, vi } from 'vitest';
import * as client from '../../adapters/providers/aws/aws-release.client.js';
import * as manual from '../../adapters/providers/aws/aws-manual-release-target.js';
import { lacksAwsImageRecord, readAwsImageRecord } from '../aws-image-record.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

afterEach(() => { vi.restoreAllMocks(); });

const target = { accountId: '111122223333', region: 'us-west-2', prefix: 'hv-app-live', credentials: { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 'c' } };
const registry = '111122223333.dkr.ecr.us-west-2.amazonaws.com/hv-app-live';
const ordinary = `${registry}@sha256:${'a'.repeat(64)}`, web = `${registry}@sha256:${'b'.repeat(64)}`;
const spec = projectSpecSchema.parse({ version: 1, project: 'app', environments: { live: { hosting: { provider: 'aws', engine: 'opentofu' }, services: {
  site: { workloadKind: 'web', startCommand: 'node site.js' }, worker: { workloadKind: 'worker', startCommand: 'node worker.js', public: false },
  nightly: { workloadKind: 'cron', startCommand: 'node job.js', cronSchedule: '0 3 * * *', public: false } } } } }).environments.live!;
const task = (name: string) => ({ serviceId: `arn:${name}`, workloadKind: 'worker', resourceType: 'ecs-service' as const, region: 'us-west-2',
  taskDefinitionArn: `arn:aws:ecs:us-west-2:111122223333:task-definition/hv-app-live-${name}:4` });
const bound = { site: { serviceId: 'arn:site', workloadKind: 'web', resourceType: 'ecs-express' as const, region: 'us-west-2' }, worker: task('worker'), nightly: task('nightly') };
const express = (image?: string) => vi.spyOn(manual, 'observeAwsExpressIdentity').mockResolvedValue({ owner: 'env', createdAt: 'now',
  service: { activeConfigurations: image ? [{ primaryContainer: { image } }] : [] } } as never);
const tasks = (images: Record<string, string>) => vi.spyOn(client, 'awsLatestTaskImages').mockImplementation(async (_, families) =>
  ({ images: Object.fromEntries(families.filter(family => images[family]).map(family => [family, images[family]!])) }));

it('rebuilds the record from what the workloads run', async () => {
  express(web); tasks({ 'hv-app-live-worker': ordinary, 'hv-app-live-nightly': ordinary });
  expect(await readAwsImageRecord(target, spec, bound)).toEqual({ imageUri: ordinary, webImageUri: web });
});

it('never takes a web service\'s own image for the ordinary one', async () => {
  express(web); tasks({});
  expect(await readAwsImageRecord(target, spec, { site: bound.site })).toBeUndefined();
});

it.each([
  ['the web service reports no single running image', () => { express(undefined); tasks({ 'hv-app-live-worker': ordinary, 'hv-app-live-nightly': ordinary }); }],
  ['a recorded task has no revision in AWS', () => { express(web); tasks({ 'hv-app-live-worker': ordinary }); }],
  ['AWS cannot be read', () => { vi.spyOn(manual, 'observeAwsExpressIdentity').mockRejectedValue(new Error('denied')); tasks({}); }],
  ['a task read is unknown', () => { express(web); vi.spyOn(client, 'awsLatestTaskImages').mockResolvedValue({ unknown: 'AWS could not read the current image of the task.' }); }],
])('reports unknown, never absent, when %s', async (_, arrange) => {
  arrange();
  expect(await readAwsImageRecord(target, spec, bound)).toEqual({ unknown: expect.any(String) });
});

it('ignores an image from another registry', async () => {
  express(web); tasks({ 'hv-app-live-worker': 'public.ecr.aws/other/app:latest', 'hv-app-live-nightly': 'public.ecr.aws/other/app:latest' });
  expect(await readAwsImageRecord(target, spec, bound)).toBeUndefined();
});

it('asks only when workloads exist and no image is recorded', () => {
  const environment = (aws: Record<string, unknown>, services: Record<string, unknown> = bound) => ({ platformBindings: { aws, services } }) as never;
  expect(lacksAwsImageRecord(environment({ kind: 'opentofu' }))).toBe(true);
  expect(lacksAwsImageRecord(environment({ kind: 'opentofu', imageUri: ordinary }))).toBe(false);
  expect(lacksAwsImageRecord(environment({ kind: 'opentofu' }, {}))).toBe(false);
  expect(lacksAwsImageRecord(environment({ kind: 'opentofu', tornDownAt: '2026-11-30T00:00:00.000Z' }))).toBe(false);
  expect(lacksAwsImageRecord(environment({}))).toBe(false);
});
