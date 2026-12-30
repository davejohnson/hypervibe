import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { azureKeyVaultSecretStore } from '../../adapters/providers/azure/azure-ops.client.js';
import { resolveDnsConnection } from '../../adapters/dns-observation/connections.js';
import { STSClient } from '@aws-sdk/client-sts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { CommandRegistry } from '../commands.js';
import { registerConnectionsTools } from '../../tools/connections.tools.js';
import { resolveStripeTransportThroughRegistry } from '../../domain/registry/stripe-integration.registry.js';
import {
  registerStripePluginForTest,
  unregisterStripePluginForTest,
} from '../../test/stripe-plugin-fixture.js';
import '../providers.js';
import { createCommandContext } from '../context.js';
import { engineGcpAdapter } from '../infrastructure-engine.js';
import { resolveAwsEngineContext } from '../infrastructure-engine-aws.js';
import { resolveAzureEngineContext } from '../infrastructure-engine-azure.js';

let directory: string;
beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-rejected-deploy-key-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  await registerStripePluginForTest();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected provider call'); }));
});
afterEach(() => {
  unregisterStripePluginForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(provider: string, credentials: Record<string, unknown>) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'example', gitRemoteUrl: 'https://github.com/example/shop.git' });
  const [saved] = ctx.repos.connections.upsertVerifiedBatch([{ provider, scope: 'example/shop',
    credentialsEncrypted: ctx.secretStore.encryptObject(credentials) }]);
  return { ctx, project, saved: saved!, status: () => ctx.repos.connections.findById(saved!.id)?.status };
}

it.each([['InvalidClientTokenId', 'failed'], ['AccessDenied', 'verified']])('handles AWS %s during normal deployment authentication', async (name, status) => {
  const f = fixture('aws', { region: 'us-west-2', accountId: '123456789012', roleArn: 'arn:aws:iam::123456789012:role/hypervibe/hypervibe-deploy',
    accessKeyId: 'synthetic-access-key', secretAccessKey: 'synthetic-aws-secret-for-testing-only' });
  const rejection = Object.assign(new Error('STS rejected the request'), { name, $metadata: { httpStatusCode: 403 } });
  const exchange = vi.spyOn(STSClient.prototype, 'send').mockRejectedValue(rejection);
  const result = await resolveAwsEngineContext(f.ctx, f.project, 'testing');
  expect(exchange).toHaveBeenCalledOnce();
  expect(f.status()).toBe(status);
  if (status === 'failed') {
    expect(result).toMatchObject({ blocked: expect.stringMatching(/reconnect/i) });
    const commands = new CommandRegistry();
    registerConnectionsTools(commands, f.ctx);
    expect(await commands.execute('hv_connections', {})).toMatchObject({ ok: true, data: {
      connections: expect.arrayContaining([expect.objectContaining({ provider: 'aws', scope: 'example/shop', status: 'failed' })]),
    } });
  }
});

it.each([[7000222, 'failed'], [7000215, 'failed'], [700016, 'verified']])('handles Entra code %s when requesting an Azure deployment token', async (code, status) => {
  const id = '91d736c8-3844-44a3-9d24-dd52a5d49fc0';
  const f = fixture('azure', { tenantId: id, clientId: id, subscriptionId: id, deployPrincipalId: id,
    resourceGroup: 'hv-example', location: 'northeurope', clientSecret: 'synthetic-azure-secret',
    clientSecretExpiresAt: '2099-01-01T00:00:00Z' });
  const exchange = vi.fn(async () => Response.json({ error: 'invalid_client', error_codes: [code] }, { status: 401 }));
  vi.stubGlobal('fetch', exchange);
  const context = await resolveAzureEngineContext(f.ctx, f.project, 'testing');
  if ('blocked' in context) throw new Error(context.blocked);
  if (code === 7000222) {
    const store = azureKeyVaultSecretStore(context.tokens, 'https://example.vault.azure.net/');
    expect(await store.read('TEST_KEY')).toMatchObject({ error: expect.stringMatching(/reconnect/i) });
    expect(f.status()).toBe('failed');
    return;
  }
  const token = context.tokens.get('https://management.azure.com/.default');
  await expect(token).rejects.toThrow();
  expect(exchange).toHaveBeenCalledOnce();
  expect(f.status()).toBe(status);
  if (status === 'failed') await expect(token).rejects.toThrow(/reconnect/i);
});

it.each([['Invalid JWT Signature.', 'failed'], ['Invalid JWT: Token must be a short-lived token.', 'verified']])(
  'handles Google token exchange response %s before using a saved deployment key', async (description, status) => {
    const projectId = 'example-shop-testing';
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const f = fixture('cloudrun', { projectId, credentials: JSON.stringify({ project_id: projectId, type: 'service_account',
      client_email: 'deploy@' + projectId + '.iam.gserviceaccount.com', private_key: privateKey }) });
    const exchange = vi.fn(async () => Response.json({ error: 'invalid_grant', error_description: description }, { status: 400 }));
    vi.stubGlobal('fetch', exchange);
    const adapter = await engineGcpAdapter(f.project);
    if (!adapter) throw new Error('Expected the saved Google adapter');
    const token = adapter.engineAccessToken();
    await expect(token).rejects.toThrow();
    expect(exchange).toHaveBeenCalledOnce();
    expect(f.status()).toBe(status);
    if (status === 'failed') await expect(token).rejects.toThrow(/reconnect/i);
  });

it.each(['rejected', 'replaced', 'resource response', 'redirected', 'permission denied'] as const)(
  'attributes a Google DNS fallback token request to its saved key (%s)', async scenario => {
    const projectId = 'example-shop-testing';
    const credential = { projectId, credentials: JSON.stringify({ type: 'service_account', project_id: projectId,
      client_email: 'deploy@' + projectId + '.iam.gserviceaccount.com' }) };
    const f = fixture('cloudrun', credential);
    const result = await resolveDnsConnection({ context: f.ctx, zone: { provider: 'gcp', zoneName: 'example.com',
      zoneId: 'example', scope: { projectId } }, scopeHints: ['example/shop'], dependencies: {
      googleToken: async () => {
        if (scenario === 'replaced') f.ctx.repos.connections.upsertVerifiedBatch([{ provider: 'cloudrun', scope: f.saved.scope,
          credentialsEncrypted: f.ctx.secretStore.encryptObject({ ...credential, replacement: true }) }]);
        throw Object.assign(new Error('private diagnostic'), { response: { status: scenario === 'permission denied' ? 403 : 400,
          url: scenario === 'resource response' ? 'https://dns.googleapis.com/dns/v1/' : 'https://oauth2.googleapis.com/token',
          redirected: scenario === 'redirected', data: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } } });
      },
    } });
    expect(f.status()).toBe(scenario === 'rejected' ? 'failed' : 'verified');
    expect(result).toHaveProperty('blocked');
    expect(JSON.stringify(result)).not.toContain('private diagnostic');
    if (scenario === 'rejected') expect(result).toMatchObject({ blocked: expect.stringContaining('Reconnect Google Cloud') });
  });

it.each([['api_key_expired', 'failed'], ['permission_error', 'verified']])('handles Stripe %s during a catalog read', async (code, status) => {
  const secretKey = 'sk_test_private_fixture_key';
  const f = fixture('stripe', { secretKey });
  const selected = await resolveStripeTransportThroughRegistry('example/shop', { mode: 'sandbox' });
  if ('error' in selected) throw new Error(selected.error);
  vi.stubGlobal('fetch', () => Response.json({ error: { type: 'invalid_request_error', code, message: 'Stripe rejected ' + secretKey } }, { status: 401 }));
  const products = selected.transport.listProducts(selected.mode);
  await expect(products).rejects.toThrow();
  expect(f.status()).toBe(status);
  await expect(products).rejects.not.toThrow(secretKey);
  if (status === 'failed') await expect(products).rejects.toThrow(/replace.*sandbox.*key/i);
});

it('reports which key expired in a paired Stripe connection and leaves separately saved credentials alone', async () => {
  const f = fixture('stripe', { sandboxSecretKey: 'sk_test_fixture', liveSecretKey: 'sk_live_fixture' });
  const [other] = f.ctx.repos.connections.upsertVerifiedBatch([{ provider: 'stripe', scope: 'example/other',
    credentialsEncrypted: f.ctx.secretStore.encryptObject({ secretKey: 'sk_test_other' }) }]);
  const selected = await resolveStripeTransportThroughRegistry('example/shop', { mode: 'live' });
  if ('error' in selected) throw new Error(selected.error);
  vi.stubGlobal('fetch', () => Response.json({ error: { code: 'api_key_expired' } }, { status: 401 }));
  await expect(selected.transport.listProducts(selected.mode)).rejects.toThrow(/replace.*live.*key/i);
  expect(f.status()).toBe('failed');
  expect(f.ctx.repos.connections.findById(other!.id)?.status).toBe('verified');
});
