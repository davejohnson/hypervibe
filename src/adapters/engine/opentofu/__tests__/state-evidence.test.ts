import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { OpenTofuEngine, stateAddresses } from '../engine.js';
import { configurationDigest, engineStatePaths, ensureEngineStateDirectories, fileDigest } from '../workspace.js';
import { OPENTOFU_VERSION } from '../versions.js';
import { runTofu } from '../runner.js';

// #559: state that was cut off or cannot be parsed is no evidence. A missing
// address in it must never read as "the resource was deleted".
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-state-evidence-'));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

function fakeBinary(bytes: number): string {
  const file = path.join(directory, `tofu-${bytes}`);
  fs.writeFileSync(file, `#!/bin/sh\nhead -c ${bytes} /dev/zero | tr '\\0' 'a'\n`, { mode: 0o755 });
  return file;
}

it.each([
  ['no-op', 'succeeded'], ['update', 'unknown'],
  ['create', 'not_started'], ['delete', 'not_started'],
  ['create,delete', 'not_started'], ['delete,create', 'not_started'],
])('checks a saved import with planned actions %s before applying it', async (operation, expected) => {
  const address = 'google_storage_bucket.build_source';
  const state = { provider: 'gcp' as const, projectId: 'demo', environmentId: 'staging', partition: 'project-shared' as const };
  const paths = engineStatePaths(state, directory);
  ensureEngineStateDirectories(paths);
  const planId = 'partial-' + operation, planFile = path.join(paths.plans, planId + '.tfplan');
  const config = { files: {}, resources: {} };
  fs.writeFileSync(planFile, 'synthetic plan');
  fs.writeFileSync(path.join(paths.plans, planId + '.config.json'), JSON.stringify(config));
  const engine = new OpenTofuEngine({ binary: 'fake', cipher: {} as never, dataDir: directory });
  const boundary = engine as unknown as { prepare(): Promise<unknown>; run(command: { kind: string }): Promise<unknown> };
  vi.spyOn(boundary, 'prepare').mockResolvedValue({ ok: true, directory: fs.mkdtempSync(path.join(directory, 'apply-')), env: {}, redact: [] });
  let applied = false;
  vi.spyOn(boundary, 'run').mockImplementation(async command => {
    if (command.kind === 'show-plan') return { exitCode: 0, stdout: JSON.stringify({ resource_changes: [{ address, type: 'google_storage_bucket',
      change: { actions: operation.split(','), importing: { id: 'test-bucket' }, before: {}, after: {} } }] }) };
    if (command.kind === 'show-state') return { exitCode: 0, stdout: JSON.stringify({ values: { root_module: { resources: applied ? [{ address, mode: 'managed' }] : [] } } }) };
    if (command.kind === 'apply') { applied = true; return { exitCode: 1, interrupted: true, stdout: '', stderr: 'interrupted' }; }
    throw new Error('Unexpected engine operation');
  });
  const result = await engine.apply({ state, planId, auth: { env: {}, redact: [] }, approvedAddresses: [address],
    backend: { providerRequirements: {} } as never, segment: { id: planId, engine: 'opentofu', addresses: [address], providerVersions: {},
      engineVersion: OPENTOFU_VERSION, planDigest: fileDigest(planFile), configurationDigest: configurationDigest(config) } });
  expect(applied).toBe(expected !== 'not_started');
  expect(result.outcomes[address]).toBe(expected);
});

describe('engine output capture', () => {
  it('says when output was cut off at the capture limit', async () => {
    const result = await runTofu({ kind: 'show-state' }, { binary: fakeBinary(9 * 1024 * 1024), workingDirectory: directory, env: {}, redact: [] });
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(true);
  });
  it('does not flag output that fits', async () => {
    const result = await runTofu({ kind: 'show-state' }, { binary: fakeBinary(1024), workingDirectory: directory, env: {}, redact: [] });
    expect(result.stdout).toHaveLength(1024);
    expect(result.truncated).toBeUndefined();
  });
});

describe('state addresses', () => {
  const state = JSON.stringify({ values: { root_module: { resources: [{ address: 'google_sql_database_instance.db', mode: 'managed' }], child_modules: [{ resources: [{ address: 'module.x.google_storage_bucket.b', mode: 'managed', tainted: true }] }] } } });
  it('reads every managed address from complete state', () => {
    expect([...stateAddresses(state)!.entries()]).toEqual([['google_sql_database_instance.db', { tainted: false }], ['module.x.google_storage_bucket.b', { tainted: true }]]);
  });
  it('treats an empty state as no resources', () => {
    expect(stateAddresses('{"format_version":"1.0"}')!.size).toBe(0);
  });
  it.each([state.slice(0, 60), '', 'not json'])('gives no evidence for unreadable state %j', (json) => {
    expect(stateAddresses(json)).toBeUndefined();
  });
});
