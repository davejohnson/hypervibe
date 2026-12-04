import '../../application/providers.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { createCommandRegistry } from '../../application/commands.js';
import { createCommandContext } from '../../application/context.js';
import * as signIn from '../../application/github-sign-in.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-github-connect-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); SqliteAdapter.getInstance(join(directory, 'data.sqlite')).migrate();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); SecretStore.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const connect = (scope?: string) => createCommandRegistry(createCommandContext())
  .execute('hv_connections', { provider: 'github', action: 'connect', ...(scope ? { scope } : {}) }) as Promise<Record<string, any>>;

it('walks the person through the code, then choosing repositories, then done, without asking for a key', async () => {
  const step = vi.spyOn(signIn, 'connectGitHub');
  step.mockResolvedValueOnce({ status: 'waiting', userCode: 'ABCD-1234', verificationUrl: 'https://github.com/login/device', expiresAt: '2026-12-02T12:15:00.000Z' });
  const waiting = await connect('dave/shop');
  expect(step).toHaveBeenCalledWith({ repository: 'dave/shop' });
  expect(waiting).toMatchObject({ ok: true, data: { status: 'waiting', userCode: 'ABCD-1234' }, next: ['hv_connections'] });
  expect(waiting.agentInstruction.message).toContain('ABCD-1234');
  expect(waiting.agentInstruction.message).toContain('https://github.com/login/device');

  const chooseUrl = 'https://github.com/apps/hypervibe-auth/installations/new';
  step.mockResolvedValueOnce({ status: 'connected', login: 'dave', accounts: [], chooseUrl, repositoryAccess: { state: 'choose', repository: 'dave/shop', chooseUrl } });
  const choose = await connect('dave/shop');
  expect(choose).toMatchObject({ ok: true, next: ['hv_connections'] });
  expect(choose.agentInstruction.message).toContain(chooseUrl);

  step.mockResolvedValueOnce({ status: 'connected', login: 'dave', accounts: ['dave'], chooseUrl, repositoryAccess: { state: 'ready', repository: 'dave/shop' } });
  const done = await connect('dave/shop');
  expect(done).toMatchObject({ ok: true, data: { status: 'connected', login: 'dave' }, next: ['hv_launch', 'hv_plan'] });
  expect(done.agentInstruction).toBeUndefined();
  expect(JSON.stringify([waiting, choose, done])).not.toMatch(/token|apiToken/i);
});

it('reports a sign-in that did not complete as an error, and an unchecked repository as a warning', async () => {
  const step = vi.spyOn(signIn, 'connectGitHub');
  step.mockResolvedValueOnce({ status: 'failed', message: 'The GitHub sign-in code ran out before it was approved. Start the connection again to get a new code.' });
  expect(await connect()).toMatchObject({ ok: false, error: { message: expect.stringContaining('ran out') } });
  step.mockResolvedValueOnce({ status: 'connected', login: 'dave', accounts: ['dave'], chooseUrl: 'x', repositoryAccess: { state: 'unknown', repository: 'dave/shop' } });
  expect(await connect('dave/shop')).toMatchObject({ ok: true, warnings: [expect.stringContaining('could not be checked')] });
});
