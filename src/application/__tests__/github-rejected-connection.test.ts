import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { AdapterFactory } from '../../domain/services/adapter.factory.js';
import { registerConnectionsTools } from '../../tools/connections.tools.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { getGitHubAdapter } from '../../domain/services/github-ops.service.js';

let directory: string;
const repo = new ConnectionRepository();
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-rejected-connection-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'local.db')).migrate();
});
afterEach(() => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

const save = (scope: string | null, apiToken: string, extra = {}) => repo.upsertVerifiedBatch([{
  provider: 'github', scope, credentialsEncrypted: getSecretStore().encryptObject({ apiToken, ...extra }),
}])[0]!;
const operations = () => {
  const result = getGitHubAdapter('example/app');
  if ('error' in result) throw new Error(result.error);
  return result.adapter;
};
const rejection = () => Response.json({ message: 'Bad credentials' }, { status: 401 });

it.each(['operations', 'inspection'])('marks only the selected saved key failed after an ordinary %s request', async entry => {
  const global = save(null, 'global-fixture');
  const selected = save('example/*', 'account-fixture');
  const other = save('other/app', 'other-fixture');
  const adapter = entry === 'operations' ? operations()
    : (await new AdapterFactory().getProviderAdapter('github', undefined, ['example/app'])).adapter;
  if (!(adapter instanceof GitHubAdapter)) throw new Error('GitHub adapter unavailable');
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    expect(url).toBe('https://api.github.com/repos/example/app');
    expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer account-fixture');
    return rejection();
  }));
  const error = await adapter.getRepository('example', 'app').catch(error => error);
  const commands = new CommandRegistry();
  registerConnectionsTools(commands, createCommandContext());
  const listed = await commands.execute('hv_connections', {});
  expect(listed).toMatchObject({ ok: true, data: { connections: expect.arrayContaining([
    expect.objectContaining({ provider: 'github', scope: selected.scope, status: 'failed' }),
    expect.objectContaining({ provider: 'github', scope: other.scope, status: 'verified' }),
    expect.objectContaining({ provider: 'github', scope: global.scope ?? 'global', status: 'verified' }),
  ]) } });
  expect(repo.findById(selected.id)!.lastVerifiedAt).toBeNull();
  expect(error.message).toMatch(/replace.*token|reconnect/i);
  expect(error.message).not.toContain('account-fixture');
});

it.each([401, 403, 404, 429, 500, 'timeout', 'redirect'] as const)('keeps the verified credential after %s', async outcome => {
  const connection = save('example/app', 'fixture');
  const response = outcome === 'redirect' ? rejection() : undefined;
  if (response) Object.defineProperty(response, 'redirected', { value: true });
  vi.stubGlobal('fetch', async () => {
    if (outcome === 'timeout') throw new Error('timeout');
    return response ?? Response.json({ message: 'Unavailable' }, { status: Number(outcome) });
  });
  await expect(operations().getRepository('example', 'app')).rejects.toThrow();
  expect(repo.findById(connection.id)!.status).toBe('verified');
});

it('records simultaneous rejections of the same credential once', async () => {
  const saved = save('example/app', 'fixture');
  const adapter = operations();
  vi.stubGlobal('fetch', async () => rejection());
  await Promise.allSettled([adapter.getRepository('example', 'app'), adapter.getRepository('example', 'app')]);
  expect(new AuditRepository().findByResource('connection', saved.id).filter(event => event.action === 'connection.failed')).toHaveLength(1);
});

it('keeps the replacement saved while GitHub was answering for the old key', async () => {
  const first = save('example/app', 'old-fixture');
  vi.stubGlobal('fetch', async () => { save('example/app', 'new-fixture'); return rejection(); });
  await expect(operations().getRepository('example', 'app')).rejects.toThrow();
  expect(repo.findById(first.id)!.status).toBe('verified');
  expect(getSecretStore().decryptObject(repo.findById(first.id)!.credentialsEncrypted)).toEqual({ apiToken: 'new-fixture' });
});

it('lets browser sign-in renew rejected access without invalidating its renewal token', async () => {
  const connection = save(null, 'access-fixture', { refreshToken: 'renewal-fixture' });
  vi.stubGlobal('fetch', async () => rejection());
  await expect(operations().getRepository('example', 'app')).rejects.toThrow();
  expect(repo.findById(connection.id)!.status).toBe('verified');
});

it('keeps the saved credential when an unauthenticated archive download rejects its signed URL', async () => {
  const connection = save('example/app', 'fixture');
  const sha = 'a'.repeat(40);
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url.includes('/commits/')) return Response.json({ sha, url: 'https://api.github.com/repos/example/app/commits/' + sha });
    if (url.includes('/tarball/')) return new Response(null, { status: 302, headers: {
      location: `https://codeload.github.com/example/app/legacy.tar.gz/${sha}`,
    } });
    expect(new URL(url).hostname).toBe('codeload.github.com');
    expect(new Headers(options?.headers).has('Authorization')).toBe(false);
    return rejection();
  });
  await expect(operations().readSourceArchive('example/app', 'main')).rejects.toThrow(/401/);
  expect(repo.findById(connection.id)!.status).toBe('verified');
});
