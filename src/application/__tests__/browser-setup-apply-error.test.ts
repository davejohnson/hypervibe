import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { savedAccessReviews } from '../../adapters/storage/review-authorization.js';
import * as awsSetup from '../../adapters/providers/aws/aws-setup.client.js';
import * as azureSetup from '../../adapters/providers/azure/azure-setup.client.js';
import { connectAws } from '../aws-connect.js';
import * as awsSignIn from '../aws-sign-in.js';
import { connectAzure } from '../azure-connect.js';
import * as azureSignIn from '../azure-sign-in.js';

const project = { id: 'proj-1', name: 'demo', gitRemoteUrl: 'https://github.com/example/demo.git' };
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'hv-browser-apply-err-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', dataDir);
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
  SqliteAdapter.getInstance(path.join(dataDir, 'hypervibe.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
  rmSync(dataDir, { recursive: true, force: true });
});

it('surfaces thrown Azure browser-approval failures instead of falling back to needs_approval', async () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const subscriptionId = '22222222-2222-4222-8222-222222222222';
  const session = {
    accessToken: 'secret-arm-token',
    refreshToken: 'secret-refresh-token',
    tenantId,
    username: 'owner@example.com',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  vi.spyOn(azureSignIn, 'signInToAzure').mockImplementation(async (params) => {
    const review = await params.review?.(session as never);
    const applied = review
      ? await review.apply().catch((error: unknown) => ({ ok: false, message: error instanceof Error ? error.message : 'Setup failed.' }))
      : undefined;
    return { status: 'signed_in', session: session as never, ...(applied && { applied }) };
  });
  vi.spyOn(azureSetup, 'listAzureSubscriptions').mockResolvedValue({
    subscriptions: [{ subscriptionId, tenantId, displayName: 'sub-test' }],
    unreachable: [],
  });
  vi.spyOn(azureSetup, 'planAzureSetup').mockResolvedValue({
    tenantId,
    subscriptionId,
    subscriptionName: 'sub-test',
    signedInAs: 'owner@example.com',
    resourceGroup: 'hv-demo',
    location: 'westus2',
    appName: 'hypervibe-deploy-demo',
    vaultName: 'hv-demo-123456',
    environments: ['production'],
    changes: [{ id: 'state-operator', state: 'create', change: 'Create state operator' }],
    ready: false,
  });
  vi.spyOn(azureSetup, 'applyAzureSetup').mockRejectedValue(
    new Error('Creating the operator application failed: 400 Request_BadRequest (secret-arm-token)')
  );

  const result = await connectAzure({ project: project as never, subscriptionId });

  expect(result).toEqual({
    status: 'failed',
    message: expect.stringContaining('Creating the operator application failed: 400 Request_BadRequest'),
  });
  expect(JSON.stringify(result)).not.toContain('secret-arm-token');
  expect(savedAccessReviews(dataDir)).toMatchObject([{ status: 'Setup failed' }]);
});

it('surfaces thrown AWS browser-approval failures instead of falling back to needs_approval', async () => {
  const session = {
    accessKeyId: 'ASIAEXAMPLE',
    secretAccessKey: 'secret-aws-key',
    sessionToken: 'secret-aws-token',
    accountId: '123456789012',
    arn: 'arn:aws:iam::123456789012:user/owner',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  vi.spyOn(awsSignIn, 'signInToAws').mockImplementation(async (params) => {
    const review = await params.review?.(session as never);
    const applied = review
      ? await review.apply().catch((error: unknown) => ({ ok: false, message: error instanceof Error ? error.message : 'Setup failed.' }))
      : undefined;
    return { status: 'signed_in', session: session as never, ...(applied && { applied }) };
  });
  vi.spyOn(awsSetup, 'planAwsSetup').mockResolvedValue({
    accountId: '123456789012',
    region: 'us-east-1',
    signedInAs: session.arn,
    roleName: 'hypervibe-deploy',
    roleArn: 'arn:aws:iam::123456789012:role/hypervibe-deploy',
    policyName: 'hypervibe-deploy',
    userName: 'hypervibe-local',
    changes: [{ id: 'role', state: 'create', change: 'Create deploy role' }],
    ready: false,
  } as never);
  vi.spyOn(awsSetup, 'applyAwsSetup').mockRejectedValue(
    new Error('Creating the deploy role failed: AccessDenied (secret-aws-token)')
  );

  const result = await connectAws({ project: project as never });

  expect(result).toEqual({
    status: 'failed',
    message: expect.stringContaining('Creating the deploy role failed: AccessDenied'),
  });
  expect(JSON.stringify(result)).not.toContain('secret-aws-token');
  expect(savedAccessReviews(dataDir)).toMatchObject([{ status: 'Setup failed' }]);
});
