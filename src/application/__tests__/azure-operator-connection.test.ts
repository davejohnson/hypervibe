import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore, SecretStore } from '../../adapters/secrets/secret-store.js';
import { connectAzure } from '../azure-connect.js';
import * as signIn from '../azure-sign-in.js';
import * as cloud from '../../adapters/providers/azure/azure-setup.client.js';
import * as adapter from '../../adapters/providers/azure/azure-engine.adapter.js';

const project = { id: 'site', name: 'site', gitRemoteUrl: 'https://github.com/example/site' };
const tenantId = '11111111-1111-4111-8111-111111111111', subscriptionId = '22222222-2222-4222-8222-222222222222';
const clientId = '33333333-3333-4333-8333-333333333333', deployPrincipalId = '44444444-4444-4444-8444-444444444444';
const operator = { resourceGroup: 'hv-state-' + '1'.repeat(20), clientId: '55555555-5555-4555-8555-555555555555', principalId: '66666666-6666-4666-8666-666666666666',
  clientSecret: 'different-private-state-password', clientSecretExpiresAt: new Date(Date.now() + 300 * 24 * 3600_000).toISOString() };
const releaseSecret = 'private-deployment-password-xyz';
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-azure-operator-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); SecretStore.resetInstance(); rmSync(directory, { recursive: true, force: true });
});

async function approveCurrentSetup(spec: Parameters<typeof connectAzure>[0]['spec']) {
  const params = { project: project as never, subscriptionId, ...(spec && { spec }) };
  const preview = await connectAzure(params);
  if (preview.status !== 'needs_approval') throw new Error('Expected an Azure setup preview');
  return connectAzure({ ...params, approved: true, setupPreviewId: preview.setupPreviewId });
}

it('encrypts the operator access alongside the app connection and retains it across ordinary setup', async () => {
  vi.spyOn(signIn, 'signInToAzure').mockResolvedValue({ status: 'signed_in', session: { accessToken: 'fixture', tenantId, username: 'human' } } as never);
  vi.spyOn(cloud, 'listAzureSubscriptions').mockResolvedValue({ subscriptions: [{ subscriptionId, tenantId, displayName: 'example' }], unreachable: [] });
  const preview = vi.spyOn(cloud, 'planAzureSetup').mockImplementation(async (_, target) => ({
    tenantId, subscriptionId, subscriptionName: 'example', signedInAs: 'human', resourceGroup: 'hv-site', location: 'westus2',
    appName: 'deploy', vaultName: 'app-secrets', environments: ['production'], changes: [], ready: false,
    ...(target.projectState && { stateOperator: { group: operator.resourceGroup, appName: 'operator', groupExists: true, missingRoles: [] } }),
  }));
  const cleanup = vi.fn();
  const apply = vi.spyOn(cloud, 'applyAzureSetup').mockImplementation(async (_, plan, options) => ({
    clientId, servicePrincipalId: deployPrincipalId, resourceGroup: plan.resourceGroup,
    ...(options.createSecret && { secret: { value: releaseSecret, expiresAt: operator.clientSecretExpiresAt } }),
    ...(plan.stateOperator && { projectStateAccess: operator, cleanup }),
  }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('login.microsoftonline.com') ?
    Response.json({ access_token: 'live-test-token' }) : Response.json({ id: '/subscriptions/' + subscriptionId + '/resourceGroups/hv-site' })));
  const run = (shared: boolean) => approveCurrentSetup({ environments: {
    production: { services: {}, hosting: { provider: 'azure', ...(shared && { managementState: 'project' }) } } } } as never);
  const first = await run(true);
  expect(first).toMatchObject({ status: 'connected' }); expect(preview.mock.calls[0]![1]).toHaveProperty('projectState', true);
  const ordinary = await run(false);
  expect(ordinary).toMatchObject({ status: 'connected' });
  expect(preview.mock.lastCall![1]).not.toHaveProperty('projectState');
  expect(apply.mock.calls[1]![2]).toEqual({ createSecret: false });
  for (const secret of [operator.clientSecret, releaseSecret]) expect(JSON.stringify([first, ordinary])).not.toContain(secret);
  const connection = new ConnectionRepository().findByProviderAndScope('azure', 'example/site')!;
  expect(connection.credentialsEncrypted).not.toContain(operator.clientSecret);
  expect(getSecretStore().decryptObject(connection.credentialsEncrypted)).toMatchObject({ clientSecret: releaseSecret, projectStateAccess: operator });
  const stale = vi.spyOn(adapter, 'verifyAzureDeployAccess').mockResolvedValueOnce({ ok: false, message: 'invalid' });
  expect(await run(true)).toMatchObject({ status: 'failed' });
  expect(cleanup).toHaveBeenCalledOnce();
  stale.mockRestore();
});

it.each(['revoked', 'revoked without project state', 'unavailable', 'disabled application', 'wrong group response', 'same target', 'full setup', 'different repository',
  'different principal', 'different client', 'different tenant', 'different subscription', 'different group'] as const)(
  'checks the existing workload password before enrolling state access (%s)', async scenario => {
    const scope = scenario === 'different repository' ? 'example/other' : 'example/site';
    const resourceGroup = 'hv-site';
    const replacement = 'new-private-workload-password';
    const reuse = scenario === 'same target' || scenario === 'full setup';
    const repo = new ConnectionRepository();
    const existing = { tenantId: scenario === 'different tenant' ? subscriptionId : tenantId, subscriptionId: scenario === 'different subscription' ? tenantId : subscriptionId,
      resourceGroup: scenario === 'different group' ? 'hv-other' : resourceGroup, location: 'westus2',
      clientId: scenario === 'different client' ? operator.clientId : clientId,
      deployPrincipalId: scenario === 'different principal' ? operator.principalId : deployPrincipalId,
      clientSecret: releaseSecret, clientSecretExpiresAt: operator.clientSecretExpiresAt };
    const [recorded] = repo.upsertVerifiedBatch([{ provider: 'azure', scope, credentialsEncrypted: getSecretStore().encryptObject(existing) }]);
    if (scenario === 'revoked without project state') repo.updateStatus(recorded!.id, 'failed');
    vi.spyOn(signIn, 'signInToAzure').mockResolvedValue({ status: 'signed_in', session: { tenantId, username: 'human' } } as never);
    vi.spyOn(cloud, 'listAzureSubscriptions').mockResolvedValue({ subscriptions: [{ subscriptionId, tenantId, displayName: 'example' }], unreachable: [] });
    vi.spyOn(cloud, 'planAzureSetup').mockResolvedValue({ tenantId, subscriptionId, subscriptionName: 'example', location: 'westus2', resourceGroup, repository: 'example/site',
      signedInAs: 'human', appName: 'deploy', vaultName: 'vault', environments: ['production'], changes: [], ready: false,
      ...(scenario !== 'revoked without project state' && { stateOperator: { group: operator.resourceGroup, appName: 'operator', groupExists: true, missingRoles: [] } }),
      ...(scenario === 'full setup' ? { workloadIdentity: { clientId, principalId: deployPrincipalId } } :
        { operatorEnrollment: { clientId, principalId: deployPrincipalId, objectId: tenantId } }) });
    const apply = vi.spyOn(cloud, 'applyAzureSetup').mockImplementation(async (_, plan, options) => ({
      clientId, servicePrincipalId: deployPrincipalId, resourceGroup: plan.resourceGroup, projectStateAccess: operator,
      ...(options.createSecret && { secret: { value: replacement, expiresAt: operator.clientSecretExpiresAt } }),
    }));
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes('login.microsoftonline.com')) return Response.json({ id: '/subscriptions/' + subscriptionId + '/resourceGroups/' +
        (scenario === 'wrong group response' ? 'hv-other' : resourceGroup) });
      const password = new URLSearchParams(String(init?.body)).get('client_secret')!;
      requests.push(password);
      if (password === releaseSecret && scenario.startsWith('revoked')) return Response.json({ error: 'invalid_client', error_codes: [7000215] }, { status: 401 });
      if (password === releaseSecret && scenario === 'unavailable') return Response.json({ error: 'temporarily_unavailable' }, { status: 503 });
      if (password === releaseSecret && scenario === 'disabled application') return Response.json({ error: 'invalid_client', error_codes: [7000112] }, { status: 401 });
      return Response.json({ access_token: 'test-token' });
    }));
    vi.spyOn(adapter, 'verifyAzureDeployAccess').mockImplementation(async access =>
      access.clientSecret === replacement || reuse ? { ok: true } : { ok: false, message: 'inaccessible' });
    const result = await approveCurrentSetup({ environments: {
      production: { services: {}, hosting: { provider: 'azure', managementState: 'project' } } } } as never);
    if (scenario === 'unavailable' || scenario === 'wrong group response' || scenario === 'disabled application') {
      expect(result.status).toBe('failed');
      expect(apply).not.toHaveBeenCalled();
      expect(repo.findByProviderAndScope('azure', scope)?.credentialsEncrypted).toBe(recorded!.credentialsEncrypted);
    } else {
      expect(result.status).toBe('connected');
      expect(apply.mock.lastCall![2].createSecret).toBe(!reuse);
      const saved = repo.findByProviderAndScope('azure', 'example/site')!;
      expect(getSecretStore().decryptObject(saved.credentialsEncrypted)).toMatchObject({ clientSecret: reuse ? releaseSecret : replacement, projectStateAccess: operator });
    }
    expect(requests.includes(releaseSecret)).toBe(!scenario.startsWith('different'));
    expect(JSON.stringify(result)).not.toContain(releaseSecret);
  });
