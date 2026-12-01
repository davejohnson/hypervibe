import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { keepTaskRevisions, mergeRepoPlatformBindings, writeRepoBindingsForEnvironment } from '../repo-bindings-file.js';

afterEach(() => { vi.unstubAllEnvs(); });

const family = (name: string) => `arn:aws:ecs:us-west-2:111122223333:task-definition/hv-app-live-${name}`;
const services = (worker: number, job: number, extra: Record<string, unknown> = {}) => ({
  web: { serviceId: 'arn:aws:ecs:us-west-2:111122223333:service/hv-app-live/web', resourceType: 'ecs-express' },
  worker: { serviceId: 'arn:aws:ecs:us-west-2:111122223333:service/hv-app-live/worker', resourceType: 'ecs-service', taskDefinitionArn: `${family('worker')}:${worker}`, ...extra },
  nightly: { serviceId: `${family('nightly')}:${job}`, resourceType: 'ecs-task', taskDefinitionArn: `${family('nightly')}:${job}` },
});
const bindings = (worker: number, job: number, extra?: Record<string, unknown>) => ({ provider: 'aws', aws: { kind: 'opentofu' }, services: services(worker, job, extra) });

it('leaves the committed file as it is when a release only moves a worker or a scheduled job to a new revision', () => {
  const root = path.join(mkdtempSync(path.join(tmpdir(), 'hv-task-revision-')), 'app');
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(path.join(root, '.hypervibe'));
  const file = path.join(root, '.hypervibe', 'bindings.json');
  const project = { id: 'p', name: 'app' } as never;
  const environment = (worker: number, job: number, extra?: Record<string, unknown>) => ({ id: 'e', projectId: 'p', name: 'live', platformBindings: bindings(worker, job, extra) }) as never;

  writeRepoBindingsForEnvironment(project, environment(1, 1), root);
  const created = readFileSync(file, 'utf8');
  expect(created).toContain(`${family('worker')}:1`);

  // A release registers revision 2 of the worker and revision 5 of the job.
  writeRepoBindingsForEnvironment(project, environment(2, 5), root);
  expect(readFileSync(file, 'utf8')).toBe(created);

  // A change that is not a release still reaches the file, and the revision in it stays put.
  writeRepoBindingsForEnvironment(project, environment(3, 6, { region: 'us-west-2' }), root);
  const changed = JSON.parse(readFileSync(file, 'utf8')).environments.live.platformBindings.services;
  expect(changed.worker).toMatchObject({ region: 'us-west-2', taskDefinitionArn: `${family('worker')}:1` });
  expect(changed.nightly).toMatchObject({ serviceId: `${family('nightly')}:1`, taskDefinitionArn: `${family('nightly')}:1` });
});

it('keeps this computer\'s newer revision when the file is pulled', () => {
  const merged = mergeRepoPlatformBindings(bindings(4, 9), bindings(1, 1)) as ReturnType<typeof bindings>;
  expect(merged.services.worker.taskDefinitionArn).toBe(`${family('worker')}:4`);
  expect(merged.services.nightly).toMatchObject({ serviceId: `${family('nightly')}:9`, taskDefinitionArn: `${family('nightly')}:9` });
});

it('takes the revision from the other side when the task family differs or this side has none', () => {
  const other = { ...bindings(1, 1), services: { ...services(1, 1), worker: { ...services(1, 1).worker, taskDefinitionArn: 'arn:aws:ecs:us-west-2:111122223333:task-definition/hv-other-worker:7' } } };
  expect((keepTaskRevisions(bindings(4, 9), other).services as ReturnType<typeof services>).worker.taskDefinitionArn).toBe('arn:aws:ecs:us-west-2:111122223333:task-definition/hv-other-worker:7');
  expect((keepTaskRevisions({ provider: 'aws' }, bindings(1, 1)).services as ReturnType<typeof services>).worker.taskDefinitionArn).toBe(`${family('worker')}:1`);
  expect((mergeRepoPlatformBindings({ provider: 'aws', aws: { kind: 'opentofu' } }, bindings(2, 3)) as ReturnType<typeof bindings>).services.worker.taskDefinitionArn).toBe(`${family('worker')}:2`);
});
