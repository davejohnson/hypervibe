import '../../application/providers.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore, getSecretStore } from '../../adapters/secrets/secret-store.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { createCommandRegistry } from '../../application/commands.js';
import { createCommandContext } from '../../application/context.js';
import { runCli } from '../../interfaces/cli/run.js';
import * as page from '../../application/local-connect-page.js';
import * as signIn from '../../application/github-sign-in.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-key-connect-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); SqliteAdapter.getInstance(join(directory, 'data.sqlite')).migrate();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); SecretStore.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const connect = (input: Record<string, unknown>) => createCommandRegistry(createCommandContext())
  .execute('hv_connections', { action: 'connect', ...input }) as Promise<Record<string, any>>;
const signedIn = (scope: string | null = null) => new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope,
  credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'signed-in-access', login: 'dave' }) }]);

it('opens the key page for SendGrid and Railway and reports the result without a value', async () => {
  const open = vi.spyOn(page, 'connectProviderKeyInBrowser');
  open.mockResolvedValueOnce({ status: 'connected', provider: 'sendgrid', scope: 'dave/shop', message: 'Hypervibe can now use SendGrid for you.' });
  const sendgrid = await connect({ provider: 'sendgrid', scope: 'dave/shop', environment: 'production', purpose: 'verify the sender' });
  expect(open).toHaveBeenLastCalledWith({ provider: 'sendgrid', scope: 'dave/shop', context: { environment: 'production', purpose: 'verify the sender' } });
  expect(sendgrid).toMatchObject({ ok: true, data: { status: 'connected', provider: 'sendgrid' }, next: ['hv_launch', 'hv_plan'] });

  open.mockResolvedValueOnce({ status: 'waiting', provider: 'railway', scope: 'global', url: 'http://127.0.0.1:1/connect/x', message: 'A Railway page is open in your browser.' });
  const railway = await connect({ provider: 'railway' });
  expect(open).toHaveBeenLastCalledWith({ provider: 'railway', context: {} });
  expect(railway).toMatchObject({ ok: true, data: { status: 'waiting' }, next: ['hv_connections'], agentInstruction: { action: 'ask_user' } });
  expect(railway.hint).toContain('action="connect"');
});

it('opens the GitHub package key page only after the GitHub sign-in, and leaves the plain sign-in alone', async () => {
  const open = vi.spyOn(page, 'connectProviderKeyInBrowser').mockResolvedValue({ status: 'connected', provider: 'github', scope: 'global', message: 'GitHub accepted the key.' });
  const github = vi.spyOn(signIn, 'connectGitHub').mockResolvedValue({ status: 'failed', message: 'not signed in' });

  const gitRemoteUrl = 'https://github.com/dave/shop';
  const project = new ProjectRepository().create({ name: 'shop', gitRemoteUrl });
  new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name, gitRemoteUrl,
    environments: { site: { hosting: { provider: 'railway' }, services: { web: {} }, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } } } }));
  const keyRequest = { project: project.name, provider: 'github', role: 'packageReadToken' };
  const context = { project: project.name, repository: 'dave/shop' };
  const early = await connect(keyRequest);
  expect(early).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('provider="github" action="connect"') } });
  expect(open).not.toHaveBeenCalled();

  signedIn();
  expect(await connect(keyRequest)).toMatchObject({ ok: true, data: { status: 'connected' }, next: ['hv_plan'] });
  expect(open).toHaveBeenLastCalledWith({ provider: 'github', credentialKey: 'packageReadToken', context });
  signedIn('dave/shop');
  await connect({ project: project.name, provider: 'github', credentialsKey: 'packageReadToken', scope: 'dave/shop' });
  expect(open).toHaveBeenLastCalledWith({ provider: 'github', credentialKey: 'packageReadToken', scope: 'dave/shop', context });
  expect(github).not.toHaveBeenCalled();

  await connect({ provider: 'github' });
  expect(github).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(2);
});

it('refuses a provider or key that has no connect page', async () => {
  const open = vi.spyOn(page, 'connectProviderKeyInBrowser');
  for (const input of [{ provider: 'stripe' }, { provider: 'cloudflare' }, { provider: 'sendgrid', credentialsKey: 'webhookKey' }]) {
    const result = await connect(input);
    expect(result, JSON.stringify(input)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(result.error.message).toContain('provider="sendgrid"');
  }
  expect(open).not.toHaveBeenCalled();
});

it('reaches the same page from the command line', async () => {
  const open = vi.spyOn(page, 'connectProviderKeyInBrowser').mockResolvedValue({ status: 'connected', provider: 'railway', scope: 'global', message: 'Hypervibe can now use Railway for you.' });
  const output: string[] = [];
  const code = await runCli(['connections', '--provider', 'railway', '--action', 'connect', '--json'], {
    initialize: false, io: { stdinIsTTY: false, confirm: async () => false, readStdin: async () => '', writeErr: (line) => output.push(line), writeOut: (line) => output.push(line) },
  });
  expect(code, output.join(' ')).toBe(0);
  expect(open).toHaveBeenCalledWith({ provider: 'railway', context: {} });
});
