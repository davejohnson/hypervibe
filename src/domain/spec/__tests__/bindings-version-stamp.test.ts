import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Environment } from '../../entities/environment.entity.js';
import type { Project } from '../../entities/project.entity.js';
import { mergeRepoPlatformBindings, readRepoBindingsFile, writeRepoBindingsForEnvironment } from '../repo-bindings-file.js';
import { HYPERVIBE_VERSION } from '../../../version.js';

let root: string, file: string;
beforeEach(() => {
  root = path.join(mkdtempSync(path.join(os.tmpdir(), 'hypervibe-bindings-stamp-')), 'app');
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(path.join(root, '.hypervibe'));
  file = path.join(root, '.hypervibe', 'bindings.json');
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(path.dirname(root), { recursive: true, force: true }); });

const bindings = { provider: 'railway', projectId: 'bound-project' };
const write = (hypervibe?: unknown) => writeFileSync(file, JSON.stringify({ version: 1, ...(hypervibe ? { hypervibe } : {}), project: 'app',
  environments: { production: { platformBindings: bindings } } }));

it('stops with the version to install when the file needs a newer Hypervibe', () => {
  write({ writtenBy: '99.4.0', oldestReader: '99.0.0' });
  expect(() => readRepoBindingsFile('app', root)).toThrow(`was written by Hypervibe 99.4.0 and needs Hypervibe 99.0.0 or newer. This is ${HYPERVIBE_VERSION}. Upgrade Hypervibe`);
});

it('reads a file this version is new enough for, and keeps the stamp when it writes', () => {
  const stamp = { writtenBy: '99.4.0', oldestReader: '0.0.1' };
  write(stamp);
  expect(readRepoBindingsFile('app', root)?.document).toMatchObject({ hypervibe: stamp, environments: { production: { platformBindings: bindings } } });
  const now = new Date();
  const project: Project = { id: 'project', name: 'app', defaultPlatform: 'railway', policies: {}, createdAt: now, updatedAt: now };
  const environment: Environment = { id: 'environment', projectId: 'project', name: 'staging', platformBindings: { provider: 'railway', projectId: 'second' }, createdAt: now, updatedAt: now };
  expect(writeRepoBindingsForEnvironment(project, environment, root)).toBe(file);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ hypervibe: stamp, environments: { production: {}, staging: {} } });
});

it('reads a file with no stamp exactly as before, and never adds one', () => {
  write();
  expect(readRepoBindingsFile('app', root)?.document).toEqual({ version: 1, project: 'app', environments: { production: { platformBindings: bindings } } });
});

it.each([{ writtenBy: 'latest', oldestReader: '1.0.0' }, { writtenBy: '1.0.0' }, { writtenBy: '1.0.0', oldestReader: '1.0.0', extra: true }])('refuses a malformed stamp %o', (stamp) => {
  write(stamp);
  expect(() => readRepoBindingsFile('app', root)).toThrow('does not match the repository bindings schema');
});

it('says to pull when the checkout is older than a state location this computer recorded', () => {
  const project = '11111111-1111-4111-8111-111111111111', environment = '22222222-2222-4222-8222-222222222222';
  const store = { provider: 'aws', account: '111122223333', region: 'us-west-2', bucket: 'hv-state-' + 'a'.repeat(24), key: 'arn:aws:kms:us-west-2:111122223333:key/12345678-1234-1234-1234-123456789012' };
  const state = (partitions: unknown[]) => ({ version: 1, repository: 'owner/app', project, environment, store, stage: 'active', partitions });
  const local = { projectState: state([{ environmentId: environment, partition: 'environment' }, { environmentId: 'shared', partition: 'project-shared' }]) };
  const older = { projectState: state([{ environmentId: environment, partition: 'environment' }]) };
  expect(() => mergeRepoPlatformBindings(local, older)).toThrow(/probably older than the last applied change: run git pull/);
  expect(mergeRepoPlatformBindings(local, local).projectState).toEqual(local.projectState);
});
