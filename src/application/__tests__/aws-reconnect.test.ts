import { withProjectLogin } from '../project-login.js';
import * as setup from '../../adapters/providers/aws/aws-setup.client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GetRoleCommand, IAMClient, ListAccessKeysCommand, NoSuchEntityException } from '@aws-sdk/client-iam';
import { STSClient } from '@aws-sdk/client-sts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { createCommandContext } from '../context.js';
import { connectAws } from '../aws-connect.js';
import * as login from '../aws-sign-in.js';
import { LOCAL_USER, WEB_INFRASTRUCTURE_POLICY, WEB_INFRASTRUCTURE_TRUST } from '../../adapters/providers/aws/aws-setup.client.js';

const account = '123456789012';
const user = `arn:aws:iam::${account}:user/hypervibe/${LOCAL_USER}`;
const role = `arn:aws:iam::${account}:role/hypervibe/hypervibe-deploy`;
const oldKey = { accessKeyId: 'SAVED-EXAMPLE-KEY-001', secretAccessKey: 'private-example'.repeat(3) };
const newKey = { accessKeyId: 'NEW-EXAMPLE-KEY-002', secretAccessKey: 'new-private-example'.repeat(3) };
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-aws-reconnect-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SecretStore.resetInstance(); SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); SecretStore.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'example-app' });
  const credentials = { ...oldKey, accountId: account, region: 'us-west-2', roleArn: role };
  const save = (scope: string, access = credentials) => ctx.repos.connections.upsert({ provider: 'aws', scope,
    credentialsEncrypted: ctx.secretStore.encryptObject(access) });
  save(project.name);
  const read = (scope = project.name) => ctx.secretStore.decryptObject<typeof credentials>(
    ctx.repos.connections.findByProviderAndScope('aws', scope)!.credentialsEncrypted);
  const session = { accessKeyId: 'personal-test-session', secretAccessKey: 'personal-sign-in', sessionToken: 'session-only',
    accountId: account, identityArn: 'arn:aws:iam::' + account + ':root', expiresAt: new Date(Date.now() + 300_000).toISOString() };
  vi.spyOn(login, 'signInToAws').mockResolvedValue({ status: 'signed_in', session });
  const evidence = { userPresent: true, created: () => {}, arn: user, assumedArn: `arn:aws:sts::${account}:assumed-role/hypervibe-deploy/hypervibe-verify`, list: (_marker?: string) => ({ AccessKeyMetadata: [] } as object), caller: (_keyId: string): { Arn: string; Account: string; UserId: string } => {
    throw Object.assign(new Error('private-error'), { name: 'InvalidClientTokenId', $metadata: { httpStatusCode: 403 } });
  } };
  const writes: string[] = [];
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation(async command => {
    switch (command.constructor.name) {
      case 'GetRoleCommand': {
        const name = (command as GetRoleCommand).input.RoleName;
        if (name === 'hypervibe-web-infrastructure') return { Role: { RoleName: name, Path: '/hypervibe/', Arn: `arn:aws:iam::${account}:role/hypervibe/${name}`,
          RoleId: 'AROAEXAMPLEWEBROLE', Tags: [{ Key: 'managed-by', Value: 'hypervibe' }], AssumeRolePolicyDocument: JSON.stringify(WEB_INFRASTRUCTURE_TRUST) } };
        throw new NoSuchEntityException({ $metadata: {}, message: 'Missing' });
      }
      case 'ListAttachedRolePoliciesCommand': return { AttachedPolicies: [{ PolicyArn: WEB_INFRASTRUCTURE_POLICY }] };
      case 'ListRolePoliciesCommand': return { PolicyNames: [] };
      case 'GetPolicyCommand': throw new NoSuchEntityException({ $metadata: {}, message: 'Missing' });
      case 'ListRolesCommand': return { Roles: [] };
      case 'GetUserCommand':
        if (!evidence.userPresent) throw new NoSuchEntityException({ $metadata: {}, message: 'Missing user' });
        return { User: { UserName: LOCAL_USER, Arn: evidence.arn, UserId: 'stable-user' } };
      case 'CreateUserCommand':
        writes.push(command.constructor.name);
        evidence.userPresent = true;
        return { User: { UserName: LOCAL_USER, Arn: evidence.arn, UserId: 'stable-user' } };
      case 'ListAccessKeysCommand': return evidence.list((command as ListAccessKeysCommand).input.Marker);
      case 'CreateAccessKeyCommand':
        writes.push(command.constructor.name);
        evidence.created();
        return { AccessKey: { UserName: LOCAL_USER, Status: 'Active', AccessKeyId: newKey.accessKeyId, SecretAccessKey: newKey.secretAccessKey } };
      default: writes.push(command.constructor.name); return {};
    }
  });
  vi.spyOn(STSClient.prototype, 'send').mockImplementation(async function(this: STSClient, command) {
    const key = await this.config.credentials();
    if (command.constructor.name === 'AssumeRoleCommand' && key.accessKeyId === newKey.accessKeyId) {
      return { Credentials: { AccessKeyId: 'assumed-deploy', SecretAccessKey: 'temporary-test', SessionToken: 'temporary-token' } };
    }
    if (command.constructor.name === 'GetCallerIdentityCommand') {
      if (key.accessKeyId === 'assumed-deploy') return { Account: account, Arn: evidence.assumedArn };
      return evidence.caller(key.accessKeyId);
    }
    throw new Error('Unexpected STS call');
  });
  const run = (setupPreviewId?: string) => connectAws({ project, ...(setupPreviewId && { approveAccountId: account, setupPreviewId }) });
  return { save, read, project, evidence, writes, run, credentials, ctx, session };
}

it.each(['deleted', 'inactive'])('recovers a %s saved deployment key through normal setup approval', async status => {
  const f = fixture();
  f.ctx.repos.connections.updateStatus(f.ctx.repos.connections.findByProviderAndScope('aws', f.project.name)!.id, 'verified');
  f.save('other-project');
  f.save('legacy-project', { ...f.credentials, roleArn: role + '-legacy' });
  const elsewhere = { ...f.credentials, accountId: '987654321012', roleArn: role.replace(account, '987654321012') };
  f.save('different-account', elsewhere);
  if (status === 'inactive') f.evidence.list = () => ({ AccessKeyMetadata: [{ UserName: LOCAL_USER, AccessKeyId: oldKey.accessKeyId, Status: 'Inactive' }] });
  const preview = await f.run();
  expect(preview.status).toBe('needs_approval');
  if (preview.status !== 'needs_approval') throw new Error('Expected a setup review');
  expect(f.writes).toEqual([]);
  const result = await f.run(preview.setupPreviewId);
  expect(result).toMatchObject({ status: 'connected', accountId: account, region: f.credentials.region });
  expect(preview.changes.some(change => /replace.*key/i.test(change.change))).toBe(true);
  expect(f.writes.filter(write => write === 'CreateAccessKeyCommand')).toHaveLength(1);
  for (const scope of [f.project.name, 'other-project', 'legacy-project']) expect(f.read(scope)).toMatchObject({ ...newKey, roleArn: role });
  expect(f.ctx.repos.connections.findByProviderAndScope('aws', f.project.name)?.status).toBe('verified');
  expect(f.read('different-account')).toEqual(elsewhere);
  for (const value of [...Object.values(oldKey), ...Object.values(newKey)]) expect(JSON.stringify([preview, result])).not.toContain(value);
});

it('recreates a missing deployment user and its key in the original account on approval', async () => {
  const f = fixture();
  f.evidence.userPresent = false;
  const preview = await f.run();
  expect(preview).toMatchObject({ status: 'needs_approval', changes: expect.arrayContaining([{ id: 'local-user', state: 'create', change: expect.any(String) }]) });
  if (preview.status !== 'needs_approval') throw new Error('Expected a setup review');
  expect(f.writes).toEqual([]);
  expect(await f.run(preview.setupPreviewId)).toMatchObject({ status: 'connected' });
  expect(f.writes.filter(name => ['CreateUserCommand', 'CreateAccessKeyCommand'].includes(name))).toEqual(['CreateUserCommand', 'CreateAccessKeyCommand']);
  expect(f.read()).toMatchObject(newKey);
});

it('reconnects an unreadable local key only to the account that hosts the app', async () => {
  const f = fixture();
  f.ctx.repos.environments.create({ projectId: f.project.id, name: 'live', platformBindings: {
    provider: 'aws', projectId: account, environmentId: 'us-west-2',
  } });
  f.ctx.repos.connections.upsert({ provider: 'aws', scope: f.project.name, credentialsEncrypted: 'unreadable-test-value' });
  const wrongSession = { ...f.session, accountId: '987654321012' };
  let heldSession = wrongSession;
  vi.mocked(login.signInToAws).mockImplementation(async () => ({ status: 'signed_in', session: heldSession }));
  vi.spyOn(login, 'discardAwsSignInSession').mockImplementation(rejected => {
    if (rejected === heldSession) heldSession = f.session;
  });
  expect(await f.run()).toMatchObject({ status: 'failed' });
  const preview = await f.run();
  expect(preview).toMatchObject({ status: 'needs_approval', accountId: account });
  if (preview.status !== 'needs_approval') throw new Error('Expected a setup review');
  expect(f.writes).toEqual([]);
  expect(await f.run(preview.setupPreviewId)).toMatchObject({ status: 'connected' });
  expect(f.read()).toMatchObject({ ...newKey, accountId: account, region: 'us-west-2' });
});

it('honors the deployed account when only the settings name the repository sharing the unreadable key', async () => {
  const f = fixture();
  f.ctx.repos.environments.create({ projectId: f.project.id, name: 'live', platformBindings: {
    provider: 'aws', projectId: account, environmentId: 'us-west-2',
  } });
  f.ctx.repos.connections.upsert({ provider: 'aws', scope: 'example/*', credentialsEncrypted: 'unreadable-test-value' });
  f.session.accountId = '987654321012';
  const spec = projectSpecSchema.parse({ version: 1, project: f.project.name, gitRemoteUrl: 'https://github.com/example/app.git',
    environments: { live: { hosting: { provider: 'aws' }, services: { web: {} } } } });
  expect(await connectAws({ project: f.project, spec })).toMatchObject({ status: 'failed', message: expect.stringContaining('account recorded') });
  expect(f.writes).toEqual([]);
});

it('checks the deployment user and available key slots when the only local key is unreadable', async () => {
  const f = fixture();
  f.ctx.repos.connections.upsert({ provider: 'aws', scope: f.project.name, credentialsEncrypted: 'unreadable-test-value' });
  f.evidence.arn = user.replace('/hypervibe/', '/other/');
  expect(await f.run()).toMatchObject({ status: 'failed' });
  f.evidence.arn = user;
  const review = await f.run();
  if (review.status !== 'needs_approval') throw new Error('Expected a setup review');
  f.evidence.list = () => ({ AccessKeyMetadata: ['first', 'second'].map(AccessKeyId => ({ UserName: LOCAL_USER, AccessKeyId, Status: 'Active' })) });
  expect(await f.run(review.setupPreviewId)).toMatchObject({ status: 'failed', message: expect.stringContaining('slots') });
  expect(f.writes).toEqual([]);
});

it.each(['denied', 'truncated', 'different user'])('preserves the saved key when IAM evidence is %s', async reason => {
  const f = fixture();
  if (reason === 'denied') f.evidence.list = () => { throw new Error(oldKey.secretAccessKey); };
  if (reason === 'truncated') f.evidence.list = () => ({ AccessKeyMetadata: [], IsTruncated: true });
  if (reason === 'different user') f.evidence.arn = user.replace('/hypervibe/', '/other/');
  const result = await f.run();
  expect(result.status).toBe('failed');
  expect(JSON.stringify(result)).not.toContain(oldKey.secretAccessKey);
  expect(f.read()).toEqual(f.credentials);
  expect(f.writes).toEqual([]);
});

it('reuses an active key for the same managed user on another project and follows the complete IAM list', async () => {
  const f = fixture();
  f.save('other-project', { ...f.credentials, ...newKey });
  f.evidence.list = marker => marker === undefined
    ? { AccessKeyMetadata: [], IsTruncated: true, Marker: 'second' }
    : { AccessKeyMetadata: [{ UserName: LOCAL_USER, AccessKeyId: newKey.accessKeyId, Status: 'Active' }], IsTruncated: false };
  const rejected = f.evidence.caller;
  f.evidence.caller = id => id === newKey.accessKeyId ? { Arn: user, Account: account, UserId: 'stable-user' } : rejected(id);
  const preview = await f.run();
  if (preview.status !== 'needs_approval') throw new Error('Expected a setup review');
  expect(preview.changes.some(change => /replace.*key/i.test(change.change))).toBe(false);
  expect(await f.run(preview.setupPreviewId)).toMatchObject({ status: 'connected' });
  expect(f.writes).not.toContain('CreateAccessKeyCommand');
  expect(f.read().accessKeyId).toBe(newKey.accessKeyId);
});

it.each(['transport', 'wrong owner', 'active but rejected', 'wrong account', 'two occupied slots'])('preserves access on %s', async reason => {
  const f = fixture();
  const row = (id: string, Status: string) => ({ UserName: LOCAL_USER, AccessKeyId: id, Status });
  if (reason === 'transport') f.evidence.caller = () => { throw new Error(oldKey.secretAccessKey); };
  if (reason === 'wrong owner') f.evidence.caller = () => ({ Arn: user + '-other', Account: account, UserId: 'different' });
  if (reason === 'active but rejected') f.evidence.list = () => ({ AccessKeyMetadata: [row(oldKey.accessKeyId, 'Active')] });
  if (reason === 'wrong account') f.session.accountId = '987654321012';
  if (reason === 'two occupied slots') f.evidence.list = () => ({ AccessKeyMetadata: [row(oldKey.accessKeyId, 'Inactive'), row('another-key', 'Active')] });
  const result = await f.run();
  expect(result.status).toBe('failed');
  expect(JSON.stringify(result)).not.toContain(oldKey.secretAccessKey);
  expect(f.writes).toEqual([]);
  expect(f.read()).toEqual(f.credentials);
});

it('requires a new review when the saved key becomes active before confirmation', async () => {
  const f = fixture();
  const review = await f.run();
  if (review.status !== 'needs_approval') throw new Error('Expected a setup review');
  f.evidence.list = () => ({ AccessKeyMetadata: [{ UserName: LOCAL_USER, AccessKeyId: oldKey.accessKeyId, Status: 'Active' }] });
  f.evidence.caller = () => ({ Arn: user, Account: account, UserId: 'stable-user' });
  expect(await f.run(review.setupPreviewId)).toMatchObject({ status: 'needs_approval' });
  expect(f.writes).toEqual([]);
  expect(f.read()).toEqual(f.credentials);
});

it('keeps a different credential saved while AWS was issuing the replacement', async () => {
  const f = fixture();
  const rotated = { ...f.credentials, accessKeyId: 'CONCURRENT-EXAMPLE-KEY', secretAccessKey: 'separate-test-key'.repeat(3) };
  const review = await f.run();
  if (review.status !== 'needs_approval') throw new Error('Expected a setup review');
  f.evidence.created = () => { f.save(f.project.name, rotated); };
  const result = await f.run(review.setupPreviewId);
  expect(result.status).toBe('failed');
  expect(f.read()).toEqual(rotated);
  expect(JSON.stringify(result)).not.toContain(rotated.secretAccessKey);
});

it('only verifies the replacement after STS identifies the intended deploy role', async () => {
  const f = fixture();
  f.evidence.assumedArn = `arn:aws:sts::${account}:assumed-role/different/hypervibe-verify`;
  const review = await f.run();
  if (review.status !== 'needs_approval') throw new Error('Expected a setup review');
  expect(await f.run(review.setupPreviewId)).toMatchObject({ status: 'failed' });
  expect(f.ctx.repos.connections.findByProviderAndScope('aws', f.project.name)?.status).toBe('failed');
});

it('keeps the first-installation path available without a saved deployment key', async () => {
  const f = fixture();
  f.ctx.repos.connections.delete(f.ctx.repos.connections.findByProviderAndScope('aws', f.project.name)!.id);
  const review = await f.run();
  if (review.status !== 'needs_approval') throw new Error('Expected a setup review');
  expect(review.changes.some(change => /replace.*key/i.test(change.change))).toBe(false);
  expect(await f.run(review.setupPreviewId)).toMatchObject({ status: 'connected' });
});

it('does not borrow a different AWS account for a new project after the person chose one', async () => {
  const { ctx, project } = fixture();
  ctx.repos.connections.updateStatus(ctx.repos.connections.findByProviderAndScope('aws', project.name)!.id, 'verified');
  const shop = ctx.repos.projects.create({ name: 'shop' });
  const selected = ctx.secretStore.encryptObject({ provider: 'aws', projectId: shop.id, identity: 'arn:aws:iam::987654321012:user/bob' });
  ctx.repos.projects.updatePolicies(shop.id, () => ({ 'localLogin.aws': selected }));
  const borrow = vi.spyOn(setup, 'awsDeploymentKeyUserId').mockResolvedValue(undefined);
  vi.mocked(login.signInToAws).mockResolvedValue({ status: 'failed', message: 'Stopped at sign-in' });
  const result = await withProjectLogin(ctx, { project: shop.id }, () => connectAws({ project: shop }));
  expect(result).toMatchObject({ message: 'Stopped at sign-in' });
  expect(borrow).not.toHaveBeenCalled();
  expect(ctx.repos.connections.findByProviderAndScope('aws', shop.name)).toBeNull();
});
