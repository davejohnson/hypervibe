import { IAMClient, NoSuchEntityException } from '@aws-sdk/client-iam';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectionRepository } from '../../../db/repositories/connection.repository.js';
import * as store from '../../../secrets/secret-store.js';
import { connectAws } from '../../../../application/aws-connect.js';
import * as login from '../../../../application/aws-sign-in.js';
import { applyAwsSetup, planAwsSetup } from '../aws-setup.client.js';

const account = '123456789012';
const name = 'hypervibe-web-infrastructure';
const arn = `arn:aws:iam::${account}:role/hypervibe/${name}`;
const managed = 'arn:aws:iam::aws:policy/service-role/AmazonECSInfrastructureRoleforExpressGatewayServices';
const session = { accountId: account, identityArn: `arn:aws:iam::${account}:root`, expiresAt: '', accessKeyId: 'test', secretAccessKey: 'test', sessionToken: 'test' };
const preview = () => planAwsSetup(session, { project: 'example', region: 'eu-west-1' });
const missing = () => new NoSuchEntityException({ $metadata: {}, message: 'Missing' });

function iam() {
  const role = { RoleName: name, Path: '/hypervibe/', Arn: arn, RoleId: 'AROAEXAMPLEFIRSTROLE', Tags: [{ Key: 'managed-by', Value: 'hypervibe' }],
    AssumeRolePolicyDocument: encodeURIComponent(JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'AllowAccessInfrastructureForECSExpressServices',
      Effect: 'Allow', Principal: { Service: 'ecs.amazonaws.com' }, Action: 'sts:AssumeRole' }] })),
    PermissionsBoundary: undefined as { PermissionsBoundaryArn: string } | undefined };
  const aws = { role, present: true, attached: [managed], moreAttached: [] as string[], moreInline: [] as string[], incomplete: false, hiddenAfterCreate: false, replaceAfterCreate: false, replaceDuringList: false,
    writes: [] as Array<{ operation: string; target?: string }> };
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation(async (command: any) => {
    const operation = command.constructor.name.replace(/Command$/, '');
    const { RoleName, Marker } = command.input;
    if (operation === 'GetRole') {
      if (RoleName !== name || !aws.present) throw missing();
      if (aws.hiddenAfterCreate && aws.writes.some(write => write.operation === 'CreateRole' && write.target === name)) {
        aws.hiddenAfterCreate = false;
        throw missing();
      }
      return { Role: role };
    }
    if (operation === 'GetPolicy' || operation === 'GetUser') throw missing();
    if (operation === 'ListAttachedRolePolicies') {
      if (aws.replaceDuringList) { aws.replaceDuringList = false; role.RoleId = 'AROAEXAMPLEREPLACEMENT'; }
      if (aws.incomplete) return { AttachedPolicies: [], IsTruncated: true };
      return Marker ? { AttachedPolicies: aws.moreAttached.map(PolicyArn => ({ PolicyArn })), IsTruncated: false } :
        { AttachedPolicies: aws.attached.map(PolicyArn => ({ PolicyArn })), IsTruncated: aws.moreAttached.length > 0, ...(aws.moreAttached.length && { Marker: 'attached-next' }) };
    }
    if (operation === 'ListRolePolicies') return Marker ? { PolicyNames: aws.moreInline, IsTruncated: false }
      : { PolicyNames: [], IsTruncated: aws.moreInline.length > 0, ...(aws.moreInline.length && { Marker: 'inline-next' }) };
    if (operation === 'ListAccessKeys') return { AccessKeyMetadata: [] };
    if (operation === 'CreateAccessKey') return { AccessKey: { UserName: command.input.UserName, Status: 'Active', AccessKeyId: 'EXAMPLE', SecretAccessKey: 'fake-key' } };
    if (operation === 'ListRoles') return { Roles: [], IsTruncated: false };
    if (/^(Create|Put|Attach|Update)/.test(operation)) {
      aws.writes.push({ operation, target: RoleName });
      if (operation === 'AttachRolePolicy' && RoleName === name) aws.attached.push(command.input.PolicyArn);
      if (operation === 'CreateRole' && RoleName === name) {
        aws.present = true;
        const created = { ...role };
        if (aws.replaceAfterCreate) role.RoleId = 'AROAEXAMPLESECONDROLE';
        return { Role: created };
      }
      return {};
    }
    throw Error(`Unexpected IAM request ${operation}`);
  });
  return aws;
}
afterEach(() => vi.restoreAllMocks());

it.each([
  ['different IAM path', (aws: ReturnType<typeof iam>) => { aws.role.Path = '/other/'; aws.role.Arn = arn.replace('/hypervibe/', '/other/'); }, /\/hypervibe\//],
  ['different account', (aws: ReturnType<typeof iam>) => { aws.role.Arn = arn.replace(account, '111122223333'); }, /123456789012/],
  ['missing ownership tag', (aws: ReturnType<typeof iam>) => { aws.role.Tags = []; }, /tag|owner/i],
  ['additional attached policy on page two', (aws: ReturnType<typeof iam>) => { aws.moreAttached.push('arn:aws:iam::aws:policy/ReadOnlyAccess'); }, /ReadOnlyAccess/],
  ['inline policy on page two', (aws: ReturnType<typeof iam>) => { aws.moreInline.push('ExamplePolicy'); }, /ExamplePolicy/],
  ['permissions boundary', (aws: ReturnType<typeof iam>) => { aws.role.PermissionsBoundary = { PermissionsBoundaryArn: `arn:aws:iam::${account}:policy/ExampleBoundary` }; }, /ExampleBoundary/],
  ['incomplete IAM list', (aws: ReturnType<typeof iam>) => { aws.incomplete = true; }, /could not (read|verify|confirm)|incomplete/i],
  ['incomplete IAM role', (aws: ReturnType<typeof iam>) => { aws.role.RoleId = ''; }, /could not verify/i],
] as const)('blocks %s in preview and after approval before any writes', async (_label, change, reason) => {
  const aws = iam();
  const approved = await preview();
  expect(approved.changes.find(change => change.id === 'web-infrastructure-role')?.state).toBe('ok');
  change(aws);
  await expect(preview()).rejects.toThrow(reason);
  await expect(applyAwsSetup(session, approved, { savedKeys: () => [] })).rejects.toThrow(reason);
  expect(aws.writes).toEqual([]);
});

it('creates a missing role after approval, and stops if a different role wins its name', async () => {
  const aws = iam();
  aws.present = false;
  aws.attached = [];
  const first = await preview();
  expect(first.region).toBe('eu-west-1');
  expect(first.changes.find(change => change.id === 'web-infrastructure-role')?.state).toBe('create');
  aws.present = true;
  await expect(applyAwsSetup(session, first, { savedKeys: () => [] })).rejects.toThrow(/changed since/i);
  expect(aws.writes).toEqual([]);
  aws.present = false;
  await applyAwsSetup(session, first, { savedKeys: () => [] });
  expect(aws.writes.filter(write => write.target === name).map(write => write.operation)).toEqual(['CreateRole', 'AttachRolePolicy']);
  const next = await preview();
  aws.role.RoleId = 'AROAEXAMPLESECONDROLE';
  aws.writes.length = 0;
  await expect(applyAwsSetup(session, next, { savedKeys: () => [] })).rejects.toThrow(/changed since/i);
  await expect(applyAwsSetup({ ...session, accountId: '111122223333' }, next, { savedKeys: () => [] })).rejects.toThrow(/different account/);
  expect(aws.writes).toEqual([]);
});

it('finishes the approved setup when IAM briefly cannot see the role it just created', async () => {
  const aws = iam();
  aws.present = false;
  aws.attached = [];
  aws.hiddenAfterCreate = true;
  await applyAwsSetup(session, await preview(), { savedKeys: () => [] });
  expect(aws.writes.filter(write => write.target === name).map(write => write.operation)).toEqual(['CreateRole', 'AttachRolePolicy']);
});

it('withholds the attachment when the new role is replaced before it can be verified', async () => {
  const aws = iam();
  aws.present = false;
  aws.attached = [];
  aws.replaceAfterCreate = true;
  await expect(applyAwsSetup(session, await preview(), { savedKeys: () => [] })).rejects.toThrow(/identity of the new IAM role/);
  expect(aws.writes).toEqual([{ operation: 'CreateRole', target: name }]);
});

it('detects replacement while reading the policies for an approved repair', async () => {
  const aws = iam();
  aws.attached = [];
  const repair = await preview();
  aws.replaceDuringList = true;
  await expect(applyAwsSetup(session, repair, { savedKeys: () => [] })).rejects.toThrow(/changed while.*reading/);
  expect(aws.writes).toEqual([]);
});

it('returns the owner-review reason through setup preview and the approved browser action', async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'hv-aws-web-role-review-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });
  const aws = iam();
  vi.spyOn(store, 'getSecretStore').mockReturnValue({} as never);
  vi.spyOn(ConnectionRepository.prototype, 'findAllByProvider').mockReturnValue([]);
  const signIn = vi.spyOn(login, 'signInToAws').mockResolvedValue({ status: 'signed_in', session });
  const project = { id: 'example', name: 'example' } as never;
  aws.moreInline = ['ExamplePolicy'];
  expect(await connectAws({ project })).toMatchObject({ status: 'failed', message: expect.stringContaining('ExamplePolicy') });
  aws.moreInline = [];
  signIn.mockImplementation(async params => {
    const reviewed = await params.review!(session);
    aws.moreInline = ['AddedSinceReview'];
    expect(await reviewed!.apply()).toMatchObject({ ok: false, message: expect.stringContaining('AddedSinceReview') });
    return { status: 'signed_in', session };
  });
  expect(await connectAws({ project })).toMatchObject({ status: 'failed', message: expect.stringContaining('AddedSinceReview') });
  expect(aws.writes).toEqual([]);
});

it('leaves an installed role alone, and repairs only a missing reviewed attachment', async () => {
  const aws = iam();
  await applyAwsSetup(session, await preview(), { savedKeys: () => [] });
  expect(aws.writes.filter(write => write.target === name)).toEqual([]);
  aws.attached = [];
  const repair = await preview();
  expect(repair.changes.find(change => change.id === 'web-infrastructure-role')?.state).toBe('update');
  await expect(applyAwsSetup(session, { ...repair, webInfrastructureRoleId: undefined }, { savedKeys: () => [] })).rejects.toThrow(/changed since/i);
  await applyAwsSetup(session, repair, { savedKeys: () => [] });
  expect(aws.writes.filter(write => write.target === name)).toEqual([{ operation: 'AttachRolePolicy', target: name }]);
  expect(aws.attached).toEqual([managed]);
});
