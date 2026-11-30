import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { verifyProductionCheckout } from '../production-git.js';

let directory: string;
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function published(deploy?: { branch: string }) {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-branch-'));
  const checkout = path.join(directory, 'checkout'), remote = path.join(directory, 'published.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', remote]);
  execFileSync('git', ['init', '-q', '-b', 'trunk', checkout]);
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  git('remote', 'add', 'origin', remote);
  mkdirSync(path.join(checkout, '.hypervibe'));
  writeFileSync(path.join(checkout, '.hypervibe/spec.json'), JSON.stringify({ version: 1, project: 'shop', environments: { production: {
    hosting: { provider: 'gcp' }, services: { web: {} }, ...(deploy ? { deploy: { strategy: 'manual', ...deploy } } : {}) } } }));
  git('add', '.'); git('commit', '-qm', 'setup'); git('push', '-q', 'origin', 'trunk');
  return checkout;
}

it('says which branch is missing when the default branch is not main and none was chosen', async () => {
  const failure = await verifyProductionCheckout(published(), 'shop', 'production').catch(error => error as Error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain('branch main, which origin does not have');
  expect((failure as Error).message).toContain('default branch is trunk');
  expect((failure as Error).message).toContain('Set deploy.branch for production');
  expect((failure as Error).message).not.toContain('Update this checkout');
});

it('names a chosen branch that was never published', async () => {
  const failure = await verifyProductionCheckout(published({ branch: 'release' }), 'shop', 'production').catch(error => error as Error);
  expect((failure as Error).message).toContain('branch release, which origin does not have');
  expect((failure as Error).message).toContain('Publish release, or change deploy.branch');
});

it('accepts the default branch once it is chosen', async () => {
  expect(await verifyProductionCheckout(published({ branch: 'trunk' }), 'shop', 'production')).toMatchObject({ branch: 'trunk' });
});
