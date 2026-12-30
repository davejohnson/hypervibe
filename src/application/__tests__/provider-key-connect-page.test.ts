import '../providers.js';
import http from 'http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore, getSecretStore } from '../../adapters/secrets/secret-store.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { RailwayAdapter } from '../../adapters/providers/railway/railway.adapter.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { createCommandContext } from '../context.js';
import { createPluginConnectContext, getPluginConnectHandler } from '../../plugin/index.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
  type SendGridPluginModule,
} from '../../test/sendgrid-plugin-fixture.js';
import { connectProviderKeyInBrowser } from '../local-connect-page.js';

let directory: string;
let sendgridPlugin: SendGridPluginModule;
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'hv-key-page-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); SqliteAdapter.getInstance(join(directory, 'data.sqlite')).migrate();
  sendgridPlugin = await registerSendGridPluginForTest();
});
afterEach(() => { unregisterSendGridPluginForTest(); vi.restoreAllMocks(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); SecretStore.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

function request(url: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({ hostname: '127.0.0.1', port: target.port, path: target.pathname, method: body ? 'POST' : 'GET',
      headers: { host: target.host, ...(body ? { 'content-type': 'application/x-www-form-urlencoded', origin: target.origin } : {}) } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** Opens the page, reads it, pastes each value in turn, and returns what the page and the command answered. */
async function paste(params: { provider: string; credentialKey: string; scope?: string }, values: string[], reuse?: { url: string; waitMs?: number }) {
  let opened = reuse?.url ?? '';
  const pluginConnect = getPluginConnectHandler(params.provider);
  const pending = pluginConnect?.provider.connect
    ? pluginConnect.provider.connect(
      createPluginConnectContext(createCommandContext(), pluginConnect.pluginName, pluginConnect.allowedProviders),
      {
        ...(params.scope ? { scope: params.scope } : {}),
        waitMs: reuse?.waitMs ?? 10_000,
        openBrowser: (url) => { opened = url; },
        context: { agent: 'Claude Code', project: 'shop' },
      }
    )
    : connectProviderKeyInBrowser({ ...params, waitMs: reuse?.waitMs ?? 10_000, openBrowser: (url) => { opened = url; }, context: { agent: 'Claude Code', project: 'shop' } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const page = await request(opened);
  const nonce = new URL(opened).pathname.split('/').pop()!;
  const responses = [];
  for (const value of values) responses.push(await request(opened, new URLSearchParams({ nonce, token: value }).toString()));
  return { page, responses, result: await pending, url: opened };
}

const stored = (provider: string, scope: string | null = null) => {
  const connection = new ConnectionRepository().findByProviderAndScope(provider, scope);
  return connection && { status: connection.status, credentials: getSecretStore().decryptObject<Record<string, unknown>>(connection.credentialsEncrypted) };
};

describe('paste page for a provider key', () => {
  it('saves and verifies a SendGrid management key without putting it in the result', async () => {
    vi.spyOn(sendgridPlugin.SendGridAdapter.prototype, 'verify').mockResolvedValue({ success: true });
    const { page, responses, result } = await paste({ provider: 'sendgrid', credentialKey: 'apiKey', scope: 'dave/shop' }, ['SG.private-management-key']);

    expect(page.body).toContain('Connect SendGrid');
    expect(page.body).toContain('https://app.sendgrid.com/settings/api_keys');
    expect(page.body).toContain('shop');
    expect(responses[0].body).toContain('SendGrid is connected');
    expect(result).toMatchObject({ status: 'connected', provider: 'sendgrid', scope: 'dave/shop' });
    expect(JSON.stringify([result, responses])).not.toContain('SG.private-management-key');
    expect(stored('sendgrid', 'dave/shop')).toEqual({ status: 'verified', credentials: { apiKey: 'SG.private-management-key' } });
    const audit = new AuditRepository().findByAction('connection.verified')[0]?.details;
    expect(audit).toMatchObject({ credentialsSource: 'local-connect-page' });
    expect(JSON.stringify(audit)).not.toContain('SG.private-management-key');
  });

  it('saves and verifies a Railway token', async () => {
    vi.spyOn(RailwayAdapter.prototype, 'connect').mockResolvedValue();
    vi.spyOn(RailwayAdapter.prototype, 'verify').mockResolvedValue({ success: true });
    const { page, result } = await paste({ provider: 'railway', credentialKey: 'apiToken' }, ['railway-private-token']);

    expect(page.body).toContain('https://railway.com/account/tokens');
    expect(page.body).toContain('across workspaces');
    expect(page.body).not.toContain('selected workspace access');
    expect(result).toMatchObject({ status: 'connected', provider: 'railway', scope: 'global' });
    expect(JSON.stringify(result)).not.toContain('railway-private-token');
    expect(stored('railway')).toMatchObject({ status: 'verified', credentials: { apiToken: 'railway-private-token' } });
  });

  it('adds the GitHub package key to the signed-in connection and keeps its GitHub access', async () => {
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: null,
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'signed-in-access', login: 'dave' }) }]);
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, id: 7, login: 'dave', scopes: ['read:packages'] });
    const { page, result } = await paste({ provider: 'github', credentialKey: 'packageReadToken' }, ['ghp_private_package_key']);

    expect(page.body).toContain('https://github.com/settings/tokens/new?scopes=read%3Apackages');
    expect(page.body).toContain('read:packages');
    expect(result).toMatchObject({ status: 'connected', provider: 'github' });
    expect(JSON.stringify(result)).not.toContain('ghp_private_package_key');
    expect(stored('github')).toMatchObject({ status: 'verified', credentials: { apiToken: 'signed-in-access', packageReadToken: 'ghp_private_package_key' } });
  });

  it('shows a plain error for a rejected key, keeps the working connection, and accepts a corrected one', async () => {
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'sendgrid', scope: null,
      credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'SG.working-key' }) }]);
    const verify = vi.spyOn(sendgridPlugin.SendGridAdapter.prototype, 'verify').mockResolvedValue({ success: false, error: 'bad SG.rejected-key' });
    const rejected = await paste({ provider: 'sendgrid', credentialKey: 'apiKey' }, ['SG.rejected-key'], { url: '', waitMs: 400 });

    expect(rejected.responses[0].status).toBe(400);
    expect(rejected.responses[0].body).toContain('SendGrid did not accept that key');
    expect(rejected.result.status).toBe('waiting');
    expect(JSON.stringify([rejected.result, rejected.responses])).not.toContain('SG.rejected-key');
    expect(stored('sendgrid')).toEqual({ status: 'verified', credentials: { apiKey: 'SG.working-key' } });

    verify.mockResolvedValue({ success: true });
    const accepted = await paste({ provider: 'sendgrid', credentialKey: 'apiKey' }, ['SG.corrected-key'], { url: rejected.url });
    expect(accepted.result.status).toBe('connected');
    expect(stored('sendgrid')).toEqual({ status: 'verified', credentials: { apiKey: 'SG.corrected-key' } });
  });

  it('does not save a GitHub package key that GitHub rejects', async () => {
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: 'dave/shop',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'signed-in-access', login: 'dave' }) }]);
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, id: 7, login: 'dave', scopes: ['repo'] });
    const { responses, result } = await paste({ provider: 'github', credentialKey: 'packageReadToken', scope: 'dave/shop' }, ['ghp_without_packages'], { url: '', waitMs: 400 });

    expect(responses[0].status).toBe(400);
    expect(responses[0].body).toContain('read:packages');
    expect(result.status).toBe('waiting');
    expect(JSON.stringify([result, responses])).not.toContain('ghp_without_packages');
    expect(stored('github', 'dave/shop')?.credentials).not.toHaveProperty('packageReadToken');
  });
});
