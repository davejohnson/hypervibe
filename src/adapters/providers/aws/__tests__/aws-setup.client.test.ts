import { GetPolicyCommand, GetPolicyVersionCommand, GetRoleCommand, GetUserCommand, IAMClient, ListAttachedRolePoliciesCommand, ListRolesCommand, NoSuchEntityException } from '@aws-sdk/client-iam';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { awsConnectionScope, chooseAwsRegion } from '../../../../application/aws-connect.js';
import { ACCOUNT_DEPLOY_ROLE, appBoundaryDocument, awsAccessCurrent, BOUNDARY, deployPolicyDocument, planAwsSetup, trustedGitHubOwners, WEB_INFRASTRUCTURE_POLICY } from '../aws-setup.client.js';

type Statement = { Sid: string; Effect: string; Action: string | string[]; Resource: string | string[]; Condition?: Record<string, Record<string, unknown>> };

describe('AWS setup', () => {
  it('lets the deploy role create app roles only under the boundary, and never change the boundary', () => {
    const statements = (deployPolicyDocument('123456789012').Statement as Statement[]);
    const create = statements.find((statement) => statement.Sid === 'CreateCappedAppRoles')!;
    expect(create.Resource).toBe('arn:aws:iam::123456789012:role/hypervibe/app/*');
    expect(create.Condition?.StringEquals?.['iam:PermissionsBoundary']).toBe('arn:aws:iam::123456789012:policy/hypervibe/hypervibe-app-boundary');
    expect(statements.filter((statement) => statement.Effect === 'Deny').map((statement) => statement.Sid)).toEqual(['KeepBoundaryFixed', 'NoBoundaryRemoval']);
    // No IAM write outside app roles: every allowed iam:* write is scoped to /hypervibe/app/.
    for (const statement of statements.filter((entry) => entry.Effect === 'Allow')) {
      const actions = ([] as string[]).concat(statement.Action);
      if (statement.Sid === 'PassWebInfrastructureRole') continue;
      if (actions.some((action) => /^iam:(Create|Put|Attach|Delete|Update|Pass)/.test(action) && action !== 'iam:CreateServiceLinkedRole')) expect(statement.Resource).toBe('arn:aws:iam::123456789012:role/hypervibe/app/*');
    }
    // The one role outside the app path can only be handed to Amazon ECS, never assumed or changed by the deploy role.
    expect(statements.find((statement) => statement.Sid === 'PassWebInfrastructureRole')).toEqual({ Sid: 'PassWebInfrastructureRole', Effect: 'Allow', Action: 'iam:PassRole',
      Resource: 'arn:aws:iam::123456789012:role/hypervibe/hypervibe-web-infrastructure', Condition: { StringEquals: { 'iam:PassedToService': 'ecs.amazonaws.com' } } });
    expect(JSON.stringify(appBoundaryDocument())).not.toMatch(/"iam:(Create|Put|Attach)/);
  });

  it('picks the AWS region nearest the app\'s other environments', () => {
    expect(chooseAwsRegion({ environments: { gcp: { hosting: { region: 'us-central1' } } } } as never)).toBe('us-east-1');
    expect(chooseAwsRegion({ environments: { gcp: { hosting: { region: 'europe-west1' } } } } as never)).toBe('eu-west-1');
    expect(chooseAwsRegion(undefined)).toBe('us-east-1');
  });

  it('shares one deploy role per account: access is saved per GitHub owner, and existing owners stay trusted', () => {
    expect(awsConnectionScope({ name: 'billforge' }, 'davejohnson/billforge')).toBe('davejohnson/*');
    expect(awsConnectionScope({ name: 'demo' })).toBe('demo');
    const trust = encodeURIComponent(JSON.stringify({ Statement: [
      { Sid: 'ThisComputer' },
      { Sid: 'GitHubActions', Condition: { StringLike: { 'token.actions.githubusercontent.com:sub': ['repo:davejohnson/*', 'repo:acme/*'] } } },
    ] }));
    expect(trustedGitHubOwners(trust)).toEqual(['acme', 'davejohnson']);
    // A per-repository trust from an earlier version is not an owner-wide one.
    expect(trustedGitHubOwners(encodeURIComponent(JSON.stringify({ Statement: [{ Condition: { StringLike: { 'token.actions.githubusercontent.com:sub': 'repo:davejohnson/billforge:*' } } }] })))).toEqual([]);
    expect(trustedGitHubOwners(undefined)).toEqual([]);
  });
});

describe('saved AWS access', () => {
  const account = '123456789012';
  const session = { accountId: account, identityArn: `arn:aws:iam::${account}:root`, expiresAt: '', accessKeyId: 'test', secretAccessKey: 'test', sessionToken: 'test' };
  afterEach(() => vi.restoreAllMocks());

  it('accepts IAM documents with reordered keys and still detects changed permissions and trust', async () => {
    const boundary = appBoundaryDocument();
    const deploy = deployPolicyDocument(account);
    const webPrincipal = { Service: 'ecs.amazonaws.com' };
    const deployPrincipal = { AWS: `arn:aws:iam::${account}:root` };
    const deployTrust = { Statement: [{ Condition: { ArnEquals: { 'aws:PrincipalArn': `arn:aws:iam::${account}:user/hypervibe/hypervibe-local` } },
      Action: 'sts:AssumeRole', Principal: deployPrincipal, Effect: 'Allow', Sid: 'ThisComputer' }], Version: '2012-10-17' };
    const webTrust = { Statement: [{ Action: 'sts:AssumeRole', Principal: webPrincipal, Effect: 'Allow', Sid: 'AllowAccessInfrastructureForECSExpressServices' }], Version: '2012-10-17' };
    vi.spyOn(IAMClient.prototype, 'send').mockImplementation(async command => {
      if (command instanceof GetPolicyCommand) return { Policy: { DefaultVersionId: 'v1' } };
      if (command instanceof GetPolicyVersionCommand) {
        const policy = command.input.PolicyArn?.endsWith('/' + BOUNDARY) ? boundary : deploy;
        // Put Statement before Version, leaving all statement and action arrays intact.
        return { PolicyVersion: { Document: encodeURIComponent(JSON.stringify({ Statement: policy.Statement, Version: policy.Version })) } };
      }
      if (command instanceof GetRoleCommand) {
        const trust = command.input.RoleName === ACCOUNT_DEPLOY_ROLE ? deployTrust : webTrust;
        return { Role: { AssumeRolePolicyDocument: encodeURIComponent(JSON.stringify(trust)) } };
      }
      if (command instanceof ListAttachedRolePoliciesCommand) return { AttachedPolicies: [{ PolicyArn: WEB_INFRASTRUCTURE_POLICY }] };
      if (command instanceof ListRolesCommand) return { Roles: [] };
      if (command instanceof GetUserCommand) return { User: {} };
      throw new Error('Unexpected IAM request');
    });

    const plan = () => planAwsSetup(session, { project: 'demo', region: 'us-east-1' });
    const checkedPolicies = (await plan()).changes.filter(change => ['boundary', 'deploy-policy', 'deploy-role', 'web-infrastructure-role'].includes(change.id));
    expect(checkedPolicies.map(change => change.state)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(await awsAccessCurrent(session, account)).toBe('current');

    const actions = (boundary.Statement as Statement[])[0].Action as string[];
    actions.reverse();
    expect(await awsAccessCurrent(session, account)).toBe('outdated');
    actions.reverse();
    actions.pop();
    expect(await awsAccessCurrent(session, account)).toBe('outdated');
    deployPrincipal.AWS = 'arn:aws:iam::000000000000:root';
    webPrincipal.Service = 'lambda.amazonaws.com';
    const changed = (await plan()).changes;
    for (const id of ['boundary', 'deploy-role', 'web-infrastructure-role']) {
      expect(changed.find(change => change.id === id)?.state).toBe('update');
    }
    expect(changed.find(change => change.id === 'deploy-policy')?.state).toBe('ok');
  });

  it('distinguishes unreadable policies from confirmed missing policies', async () => {
    vi.spyOn(IAMClient.prototype, 'send')
      .mockImplementationOnce(async () => ({ Policy: { DefaultVersionId: 'v1' } }))
      .mockImplementationOnce(async () => ({ PolicyVersion: { Document: 'unreadable' } }))
      .mockRejectedValue(new NoSuchEntityException({ $metadata: {}, message: 'Policy missing' }));
    expect(await awsAccessCurrent(session, account)).toHaveProperty('unknown');
    expect(await awsAccessCurrent(session, account)).toBe('outdated');
  });

  it('accepts the account deploy role as well as per-project roles from earlier versions', async () => {
    const { AwsEngineCredentialsSchema } = await import('../aws-engine.adapter.js');
    const base = { accessKeyId: 'AKIAEXAMPLEEXAMPLE12', secretAccessKey: 'x'.repeat(40), accountId: '123456789012', region: 'us-west-2' };
    expect(AwsEngineCredentialsSchema.safeParse({ ...base, roleArn: 'arn:aws:iam::123456789012:role/hypervibe/hypervibe-deploy' }).success).toBe(true);
    expect(AwsEngineCredentialsSchema.safeParse({ ...base, roleArn: 'arn:aws:iam::123456789012:role/hypervibe/hypervibe-deploy-billforge' }).success).toBe(true);
    expect(AwsEngineCredentialsSchema.safeParse({ ...base, roleArn: 'arn:aws:iam::123456789012:role/hypervibe/someone-else' }).success).toBe(false);
  });
});
