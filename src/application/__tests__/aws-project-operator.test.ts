import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { createCommandContext } from '../context.js';
import { resolveAwsEngineContext } from '../infrastructure-engine-aws.js';
import { prepareAwsProjectState } from '../aws-project-management.js';
import { prepareAzureProjectState } from '../azure-project-management.js';
import * as login from '../aws-sign-in.js';
import * as azureLogin from '../azure-sign-in.js';
import * as azureState from '../../adapters/providers/azure/tofu/azure-project-state.js';
import { azureProjectStateNames } from '../../adapters/providers/azure/tofu/azure-state-names.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-project-operator-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(directory, 'test.db')).migrate();
});
afterEach(() => { vi.restoreAllMocks(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const account = '123456789012', region = 'us-east-1', repository = 'owner/app';
const suffix = canonicalJsonSha256([repository, 'app', account, region]).slice(0,24);
const bucket = 'hv-state-' + suffix, name = 'hv-manage-' + suffix;
const role = `arn:aws:iam::${account}:role/hypervibe/management/${name}`;
const session = (user: string) => ({ accessKeyId: 'console-key-' + user, secretAccessKey: 'console-secret-' + user, sessionToken: 'console-token-' + user,
  identityArn: `arn:aws:iam::${account}:user/${user}`, accountId: account, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
const granted = { AssumedRoleUser: { Arn: `arn:aws:sts::${account}:assumed-role/${name}/hypervibe-project-management` },
  Credentials: { AccessKeyId: 'management-access', SecretAccessKey: 'management-secret', SessionToken: 'management-token', Expiration: new Date(Date.now() + 3_600_000) } };
function checkout() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'app', gitRemoteUrl: 'https://github.com/owner/app.git' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'testing' });
  const store = { provider: 'aws', account, region, bucket, key: `arn:aws:kms:${region}:${account}:key/12345678-1234-1234-1234-123456789012` };
  ctx.repos.environments.updatePlatformBindings(environment.id, { projectState: { version: 1, repository, project: project.id, environment: environment.id,
    store, stage: 'active', partitions: [{ environmentId: environment.id, partition: 'environment' }] } });
  return () => resolveAwsEngineContext(ctx, project, environment.name);
}
it('uses each operator’s own sign-in and rechecks the exact project role for another invocation after revocation', async () => {
  const resolve = checkout();
  vi.spyOn(login, 'signInToAws').mockResolvedValueOnce({ status: 'signed_in', session: session('alice') })
    .mockResolvedValue({ status: 'signed_in', session: session('bob') });
  const assume = vi.spyOn(STSClient.prototype, 'send').mockImplementationOnce(async () => granted).mockImplementationOnce(async () => granted)
    .mockRejectedValueOnce(Object.assign(new Error('Native authorization denied'), { name: 'AccessDenied' }));
  for (const user of ['alice', 'bob']) {
    const result = await resolve();
    if ('blocked' in result) throw new Error(result.blocked);
    expect(result.credentials).toEqual({ accessKeyId: 'management-access', secretAccessKey: 'management-secret', sessionToken: 'management-token' });
    expect(result.auth.projectState?.(result.state)?.backend).toEqual({ s3: expect.objectContaining({ bucket }) });
    expect(result.auth.redact).toContain(session(user).secretAccessKey);
  }
  expect(await resolve()).toEqual({ blocked: expect.stringContaining('AWS did not authorize') });
  expect(assume).toHaveBeenCalledTimes(3);
  for (const [command] of assume.mock.calls) {
    expect(command).toBeInstanceOf(AssumeRoleCommand);
    expect(command.input).toEqual({ RoleArn: role, RoleSessionName: 'hypervibe-project-management', DurationSeconds: 3600 });
  }
});

it('stops without a role session for a repository-only checkout, wrong account, or mismatched STS role response', async () => {
  const resolve = checkout();
  vi.spyOn(login, 'signInToAws').mockResolvedValueOnce({ status: 'waiting', url: 'http://127.0.0.1/sign-in', message: 'Sign in' })
    .mockResolvedValueOnce({ status: 'signed_in', session: { ...session('bob'), accountId: '999999999999' } })
    .mockResolvedValueOnce({ status: 'signed_in', session: session('bob') });
  const assume = vi.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({ ...granted, AssumedRoleUser: { Arn: `arn:aws:sts::${account}:assumed-role/hypervibe-deploy/github` } }));
  expect(await resolve()).toEqual({ blocked: expect.stringContaining('Finish your AWS sign-in') });
  expect(await resolve()).toEqual({ blocked: expect.stringContaining('different account') });
  expect(assume).not.toHaveBeenCalled();
  expect(await resolve()).toEqual({ blocked: expect.stringContaining('did not verify') });
});

it('uses browserSignIn’s interface-aware wait instead of a 1-second timeout for both operator access and project state setup', async () => {
  const resolve = checkout();
  const signIn = vi.spyOn(login, 'signInToAws').mockResolvedValue({ status: 'waiting', url: 'http://127.0.0.1/sign-in', message: 'Sign in' });
  await resolve();
  expect(signIn).toHaveBeenCalledWith(expect.objectContaining({ region }));
  expect(signIn.mock.calls[0]![0]).not.toHaveProperty('waitMs');

  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'setup-app', gitRemoteUrl: 'https://github.com/owner/setup-app.git' });
  ctx.repos.environments.create({ projectId: project.id, name: 'testing' });
  ctx.repos.connections.upsertVerifiedBatch([{
    provider: 'aws',
    scope: 'owner/*',
    credentialsEncrypted: ctx.secretStore.encryptObject({
      accountId: account, region, accessKeyId: 'AKIAEXAMPLE123456789', secretAccessKey: 's'.repeat(40),
      roleArn: `arn:aws:iam::${account}:role/hypervibe/hypervibe-deploy`,
    }),
  }]);
  vi.spyOn(STSClient.prototype, 'send').mockResolvedValue({
    AssumedRoleUser: { Arn: `arn:aws:sts::${account}:assumed-role/hypervibe-deploy/hypervibe` },
    Credentials: { AccessKeyId: 'deploy-key', SecretAccessKey: 'deploy-secret', SessionToken: 'deploy-token', Expiration: new Date(Date.now() + 3_600_000) },
  } as never);
  const setup = await prepareAwsProjectState(ctx, {
    project,
    environmentName: 'testing',
    specRevision: 1,
    spec: { version: 1, project: 'setup-app', secrets: {}, environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu', managementState: 'project' }, services: {} } } } as never,
  }, 'owner/setup-app');
  if ('blocked' in setup) throw new Error(setup.blocked);
  signIn.mockClear();
  await setup.administrator();
  expect(signIn).toHaveBeenCalledWith(expect.objectContaining({
    region,
    context: expect.objectContaining({ project: 'setup-app', repository: 'owner/setup-app' }),
  }));
  expect(signIn.mock.calls[0]![0]).not.toHaveProperty('waitMs');

  const tenantId = '11111111-1111-4111-8111-111111111111';
  const subscriptionId = '22222222-2222-4222-8222-222222222222';
  const stateGroup = azureProjectStateNames('owner/setup-app', 'setup-app', subscriptionId, tenantId, 'hv-setup-app').group;
  ctx.repos.connections.upsertVerifiedBatch([{
    provider: 'azure',
    scope: 'owner/setup-app',
    credentialsEncrypted: ctx.secretStore.encryptObject({
      tenantId, subscriptionId, resourceGroup: 'hv-setup-app', location: 'westus2',
      clientId: '33333333-3333-4333-8333-333333333333', deployPrincipalId: '44444444-4444-4444-8444-444444444444',
      clientSecret: 'azure-deploy-secret-value-123456', clientSecretExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      projectStateAccess: {
        resourceGroup: stateGroup,
        clientId: '55555555-5555-4555-8555-555555555555',
        principalId: '66666666-6666-4666-8666-666666666666',
        clientSecret: 'azure-state-secret-value-123456',
        clientSecretExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    }),
  }]);
  const azureSetup = await prepareAzureProjectState(ctx, {
    project,
    environmentName: 'testing',
    specRevision: 1,
    spec: { version: 1, project: 'setup-app', secrets: {}, environments: { testing: { hosting: { provider: 'azure', engine: 'opentofu', managementState: 'project' }, services: {} } } } as never,
  }, 'owner/setup-app');
  if ('blocked' in azureSetup) throw new Error(azureSetup.blocked);
  vi.spyOn(azureState, 'inspectAzureStateNames').mockResolvedValueOnce('unknown');
  const azureSignIn = vi.spyOn(azureLogin, 'signInToAzure').mockResolvedValue({ status: 'waiting', url: 'http://127.0.0.1/azure', message: 'Sign in' });
  await expect(azureSetup.available({ env: {}, redact: [] }, ['azurerm_storage_account.state'])).rejects.toThrow(/Finish Azure administrator sign-in/);
  expect(azureSignIn).toHaveBeenCalledOnce();
  expect(azureSignIn.mock.calls[0]![0]).not.toHaveProperty('waitMs');
});
