/**
 * Runs the managed pinned OpenTofu binary in ordinary acceptance. Uses only
 * the built-in terraform_data resource, so it
 * needs no cloud account; the Cloud Run validation step downloads the pinned
 * Google provider and verifies its checksum.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { EngineStateIdentity } from '../../../../domain/ports/infrastructure-engine.port.js';
import { OpenTofuEngine } from '../engine.js';
import { engineProcessEnv } from '../runner.js';
import { encryptionEnvironment, engineStatePaths, fileDigest, loadOrCreateStatePassphrase, materializeWorkingDirectory } from '../workspace.js';
import { cipher, builtinBackend, config, auth, useLiveEngine } from './live-engine.fixture.js';

describe('OpenTofu engine (real binary, no cloud writes): a write racing a state transfer', () => {
  const live = useLiveEngine();
  const { dataDir, state } = live;
  let engine: OpenTofuEngine;
  let binary: string;
  beforeAll(() => { engine = live.engine; binary = live.binary; });

  it('preserves a lower-serial destination with the same lineage, including a write racing the transfer', async () => {
    const identity: EngineStateIdentity = { ...state, environmentId: 'divergent' };
    const target = { backend: builtinBackend, state: identity };
    const destination = path.join(dataDir, 'remote-divergent');
    const projectAuth = { ...auth, projectState: () => ({ backend: { local: { path: destination } },
      encryption: encryptionEnvironment('only-the-project-can-read-this-new-key-0000', 'project').TF_ENCRYPTION! }) };
    const localPath = engineStatePaths(identity, dataDir).statePath;
    const transfer = (client = engine) => client.migrateProjectState({ ...target, auth: projectAuth, sourceDigest: fileDigest(localPath) });
    const change = async (planId: string, access: typeof auth, resources: Record<string, {input: string}>, address: string) => {
      const plan = await engine.plan({ ...target, planId, auth: access, configuration: config(resources) });
      if (!plan.ok) throw new Error(plan.error);
      const addresses = ['terraform_data.' + address];
      expect((await engine.apply({ ...target, planId, auth: access, segment: { ...plan.segment, addresses }, approvedAddresses: addresses })).outcomes)
        .toEqual({ [addresses[0]!]: 'succeeded' });
    };
    const exactNumber = '${tonumber("9007199254740993")}';
    await change('divergent-base', auth, { original: {input: exactNumber} }, 'original');
    const first = await transfer();
    expect(first).toMatchObject({ ok: true });
    const original = fileDigest(destination);
    expect(await transfer()).toEqual(first);
    expect(fileDigest(destination)).toBe(original);
    await change('divergent-remote', projectAuth, { original: {input: exactNumber}, destination_only: {input: 'retain'} }, 'destination_only');
    for (const input of ['step1', 'step2', 'step3']) await change('divergent-' + input, auth, { original: {input} }, 'original');
    const metadata = async (file: string, encryption: string) => {
      const cwd = materializeWorkingDirectory({ parent: dataDir, configuration: {files:{}, resources:{}}, requirements:{}, statePath: file });
      const env = engineProcessEnv({TF_ENCRYPTION: encryption});
      await promisify(execFile)(binary, ['init', '-input=false', '-lockfile=readonly'], {cwd, env});
      const {stdout} = await promisify(execFile)(binary, ['state', 'pull'], {cwd, env});
      const snapshot = JSON.parse(stdout) as {lineage:string; serial:number; resources:Array<{name:string; instances:Array<{attributes:{id:string}}>}>};
      return {lineage: snapshot.lineage, serial: snapshot.serial,
        retainedId: snapshot.resources.find(r => r.name === 'destination_only')?.instances[0]?.attributes.id};
    };
    const sourceMetadata = await metadata(localPath, encryptionEnvironment(loadOrCreateStatePassphrase(engineStatePaths(identity, dataDir), cipher)).TF_ENCRYPTION!);
    const destinationMetadata = await metadata(destination, projectAuth.projectState().encryption);
    expect(sourceMetadata.lineage).toBe(destinationMetadata.lineage);
    expect(sourceMetadata.serial).toBeGreaterThan(destinationMetadata.serial);
    expect(destinationMetadata.retainedId).toEqual(expect.any(String));
    const retained = fileDigest(destination);
    expect(await transfer()).toMatchObject({ ok: false, error: expect.stringMatching(/already contains different/) });
    expect(fileDigest(destination)).toBe(retained);

    const wrapper = (name: string, commands: string[]) => {
      const script = path.join(dataDir, name + '.sh');
      fs.writeFileSync(script, ['#!/bin/sh', ...commands, 'exec ' + JSON.stringify(binary) + ' "$@"'].join('\n'), {mode: 0o700});
      return new OpenTofuEngine({ binary: script, cipher, dataDir });
    };
    const attempted = path.join(dataDir, 'unknown-destination-push');
    const unreadable = wrapper('unreadable', [
      'if [ "$1" = state ] && [ "$2" = pull ] && grep -Fq ' + JSON.stringify(destination) + ' ./*.tf.json; then exit 1; fi',
      'if [ "$1" = state ] && [ "$2" = push ]; then touch ' + JSON.stringify(attempted) + '; fi',
    ]);
    expect(await transfer(unreadable)).toMatchObject({ok:false, error: expect.stringMatching(/could not be read/i)});
    expect(fs.existsSync(attempted)).toBe(false);
    expect(fileDigest(destination)).toBe(retained);

    // Introduce the independently applied state after the empty read, immediately before
    // the pinned binary acquires its native state lock. Never alter either state document.
    fs.renameSync(destination, destination + '.racing');
    const racing = wrapper('race', ['if [ "$1" = state ] && [ "$2" = push ]; then',
      '  mv ' + JSON.stringify(destination + '.racing') + ' ' + JSON.stringify(destination) + ' || exit 1', 'fi']);
    expect(await transfer(racing)).toMatchObject({ ok: false });
    expect(fileDigest(destination)).toBe(retained);
  }, 300_000);
});
