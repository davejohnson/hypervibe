import {execFileSync} from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {vi, onTestFinished} from 'vitest';
import {engineStatePaths, ensureEngineStateDirectories} from '../../adapters/engine/opentofu/workspace.js';
import type {EngineStateIdentity} from '../../domain/ports/infrastructure-engine.port.js';
import {verifyProductionCheckout} from '../production-git.js';
import {productionSource} from '../../lib/production-source.js';
import type {ProjectSpec} from '../../domain/spec/spec.schema.js';

export function retainLocalEngineState(directory: string, identity: EngineStateIdentity) {
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(directory, 'data'));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const paths = engineStatePaths(identity);
  ensureEngineStateDirectories(paths);
  writeFileSync(paths.statePath, JSON.stringify({version: 4, serial: 1, resources: []}), {mode: 0o600});
}

export async function switchedProductionCheckout(directory: string, spec: ProjectSpec) {
  const checkout = path.join(directory, 'checkout'), remote = path.join(directory, 'published.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Release Test',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8', stdio: 'pipe'}).trim();
  git('remote', 'add', 'origin', remote);
  mkdirSync(path.join(checkout, '.hypervibe'));
  writeFileSync(path.join(checkout, '.hypervibe/spec.json'), JSON.stringify(spec));
  writeFileSync(path.join(checkout, 'Dockerfile'), 'FROM scratch\n');
  writeFileSync(path.join(checkout, 'version.txt'), 'published');
  git('add', '.'); git('commit', '-qm', 'admitted production source'); git('push', 'origin', 'main');
  git('switch', '-qc', 'other');
  writeFileSync(path.join(checkout, 'version.txt'), 'other');
  git('commit', '-qam', 'another branch'); git('switch', '-q', 'main');
  const source = await verifyProductionCheckout(checkout, spec.project, 'production');
  return {checkout, source, run: <T>(build: () => Promise<T>) => productionSource.run(source, () => {
    git('switch', '-q', 'other');
    return build();
  })};
}
