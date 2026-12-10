import { GetPolicyCommand, GetPolicyVersionCommand, GetRoleCommand, GetUserCommand, IAMClient, ListAttachedRolePoliciesCommand, ListRolePoliciesCommand, ListRolesCommand, NoSuchEntityException } from '@aws-sdk/client-iam';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { awsConnectionScope, chooseAwsRegion, connectAws } from '../../../../application/aws-connect.js';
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

  it('limits custom HTTPS tagging and destructive grants for CloudFront and ACM, including every overlapping allow', () => {
    const account = '123456789012';
    const statements = deployPolicyDocument(account, true, true).Statement as Statement[];
    const grants = (action: string) => statements.filter(statement => statement.Effect === 'Allow'
      && [statement.Action].flat().some(pattern => new RegExp('^' + pattern.replaceAll('*', '.*').replaceAll('?', '.') + '$', 'i').test(action)));
    const resources = [`arn:aws:cloudfront::${account}:distribution/*`, `arn:aws:acm:us-east-1:${account}:certificate/*`];
    const tagKeys = ['managed-by', 'hv-environment', 'hv-domain', 'hv-service'];
    for (const action of ['cloudfront:TagResource', 'acm:AddTagsToCertificate']) {
      const allowed = grants(action);
      expect(allowed).toHaveLength(1);
      expect(allowed[0]?.Resource).toEqual(resources);
      const condition = allowed[0]!.Condition;
      expect(condition?.StringEquals?.['aws:RequestTag/managed-by']).toBe('hypervibe');
      expect(condition?.['ForAllValues:StringEquals']?.['aws:TagKeys']).toEqual(tagKeys);
      for (const key of tagKeys.slice(1)) expect(condition?.StringLike?.['aws:RequestTag/' + key]).toBe('?*');
      for (const key of tagKeys) {
        // An existing finance-owned tag must never be replaceable by the requested Hypervibe tag.
        expect(condition?.StringEqualsIfExists?.['aws:ResourceTag/' + key]).toBe('${aws:RequestTag/' + key + '}');
      }
    }
    expect(statements).toContainEqual({
      Effect: 'Deny', Action: 'acm:AddTagsToCertificate', Resource: `arn:aws:acm:us-east-1:${account}:certificate/*`,
      Condition: { StringNotEquals: { 'acm:CertificateKeyPairOrigin': 'AWS_MANAGED' } },
    });
    for (const action of ['cloudfront:UpdateDistribution', 'cloudfront:DeleteDistribution', 'acm:DeleteCertificate']) {
      expect(grants(action)).toHaveLength(1);
      expect(grants(action)[0]?.Resource).toEqual(resources);
      const condition = grants(action)[0]?.Condition;
      expect(condition?.StringEquals?.['aws:ResourceTag/managed-by']).toBe('hypervibe');
      for (const key of tagKeys.slice(1)) expect(condition?.StringLike?.['aws:ResourceTag/' + key]).toBe('?*');
    }
    for (const action of ['cloudfront:UntagResource', 'acm:RemoveTagsFromCertificate', 'acm:ExportCertificate', 'acm:ImportCertificate']) {
      expect(grants(action)).toHaveLength(0);
    }
    expect(grants('acm:RequestCertificate')[0]?.Condition).toMatchObject({ StringEquals: {
      'aws:RequestedRegion': 'us-east-1', 'acm:ValidationMethod': 'DNS',
    }, Null: { 'acm:CertificateAuthority': 'true' }, StringEqualsIfExists: { 'acm:Export': 'DISABLED' } });
    expect(JSON.stringify(deployPolicyDocument(account, true, true)).length).toBeLessThanOrEqual(6144);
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
        return { Role: { RoleName: command.input.RoleName, Path: '/hypervibe/', Arn: `arn:aws:iam::${account}:role/hypervibe/${command.input.RoleName}`,
          RoleId: 'AROAEXAMPLEROLE', Tags: [{ Key: 'managed-by', Value: 'hypervibe' }], AssumeRolePolicyDocument: encodeURIComponent(JSON.stringify(trust)) } };
      }
      if (command instanceof ListAttachedRolePoliciesCommand) return { AttachedPolicies: [{ PolicyArn: WEB_INFRASTRUCTURE_POLICY }] };
      if (command instanceof ListRolePoliciesCommand) return { PolicyNames: [] };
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
    await expect(plan()).rejects.toThrow(/trust policy differs/);
    webPrincipal.Service = 'ecs.amazonaws.com';
    const changed = (await plan()).changes;
    for (const id of ['boundary', 'deploy-role']) {
      expect(changed.find(change => change.id === id)?.state).toBe('update');
    }
    expect(changed.find(change => change.id === 'deploy-policy')?.state).toBe('ok');
    expect(changed.find(change => change.id === 'web-infrastructure-role')?.state).toBe('ok');
  });

  it.each([true, false])('shows existing resource authority in both connection approvals even when the policy is already current (custom HTTPS %s)', async customDomains => {
    const directory = mkdtempSync(path.join(tmpdir(), 'hv-aws-setup-'));
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });
    const login = await import('../../../../application/aws-sign-in.js');
    const store = await import('../../../secrets/secret-store.js');
    const { ConnectionRepository } = await import('../../../db/repositories/connection.repository.js');
    vi.spyOn(store, 'getSecretStore').mockReturnValue({} as never);
    vi.spyOn(ConnectionRepository.prototype, 'findAllByProvider').mockReturnValue([]);
    vi.spyOn(IAMClient.prototype, 'send').mockImplementation(async command => {
      if (command instanceof GetPolicyCommand) return { Policy: { DefaultVersionId: 'v1' } };
      if (command instanceof GetPolicyVersionCommand) {
        const policy = command.input.PolicyArn?.endsWith('/' + BOUNDARY) ? appBoundaryDocument() : deployPolicyDocument(account, false, customDomains);
        return { PolicyVersion: { Document: encodeURIComponent(JSON.stringify(policy)) } };
      }
      if (command instanceof ListRolesCommand) return { Roles: [] };
      throw new NoSuchEntityException({ $metadata: {}, message: 'Missing' });
    });
    let page = '';
    vi.spyOn(login, 'signInToAws').mockImplementation(async params => {
      const review = await params.review!(session);
      page = [review?.leadHtml, ...(review?.items ?? [])].join(' ');
      return { status: 'signed_in', session };
    });
    const result = await connectAws({ project: { id: 'demo', name: 'demo' } as never });
    expect(result.status).toBe('needs_approval');
    if (result.status !== 'needs_approval') throw new Error('Missing connection review');
    for (const approval of [page, result.message]) {
      if (customDomains) {
        expect(approval).toMatch(/custom origin header values.{0,45}(every|all|other) CloudFront distribution/i);
        expect(approval).toMatch(/existing CloudFront distribution/i);
        expect(approval).toMatch(/redirect.{0,18}traffic.{0,15}delete/i);
        expect(approval).toMatch(/existing AWS-issued ACM certificate.{0,35}us-east-1/i);
        expect(approval).toMatch(/delete (it|them|that certificate)/i);
      } else {
        expect(approval).toMatch(/export.{0,25}private keys.{0,20}exportable certificates/i);
        expect(approval).toMatch(/full access to AWS Certificate Manager \(ACM\) in every region/i);
      }
    }
  });

  it('distinguishes unreadable policies from confirmed missing policies', async () => {
    vi.spyOn(IAMClient.prototype, 'send')
      .mockImplementationOnce(async () => ({ Policy: { DefaultVersionId: 'v1' } }))
      .mockImplementationOnce(async () => ({ PolicyVersion: { Document: 'unreadable' } }))
      .mockRejectedValue(new NoSuchEntityException({ $metadata: {}, message: 'Policy missing' }));
    expect(await awsAccessCurrent(session, account)).toHaveProperty('unknown');
    expect(await awsAccessCurrent(session, account)).toBe('outdated');
  });

  it('keeps unchanged AWS accounts current on upgrade while requiring the updated boundary for outbound web identity', async () => {
    const legacyBoundary = appBoundaryDocument(false, false);
    const deploy = deployPolicyDocument(account);
    vi.spyOn(IAMClient.prototype, 'send').mockImplementation(async command => {
      if (command instanceof GetPolicyCommand) return { Policy: { DefaultVersionId: 'v1' } };
      if (command instanceof GetPolicyVersionCommand) {
        const policy = command.input.PolicyArn?.endsWith('/' + BOUNDARY) ? legacyBoundary : deploy;
        return { PolicyVersion: { Document: encodeURIComponent(JSON.stringify(policy)) } };
      }
      throw new Error('Unexpected IAM request');
    });
    // Unchanged apps without outbound web identity are not blocked on upgrade.
    expect(await awsAccessCurrent(session, account, false, false, false, false)).toBe('current');
    // Environments using AWS outbound web identity federation require the updated boundary ceiling.
    expect(await awsAccessCurrent(session, account, false, false, false, true)).toBe('outdated');
  });

  it('accepts the account deploy role as well as per-project roles from earlier versions', async () => {
    const { AwsEngineCredentialsSchema } = await import('../aws-engine.adapter.js');
    const base = { accessKeyId: 'AKIAEXAMPLEEXAMPLE12', secretAccessKey: 'x'.repeat(40), accountId: '123456789012', region: 'us-west-2' };
    expect(AwsEngineCredentialsSchema.safeParse({ ...base, roleArn: 'arn:aws:iam::123456789012:role/hypervibe/hypervibe-deploy' }).success).toBe(true);
    expect(AwsEngineCredentialsSchema.safeParse({ ...base, roleArn: 'arn:aws:iam::123456789012:role/hypervibe/hypervibe-deploy-billforge' }).success).toBe(true);
    expect(AwsEngineCredentialsSchema.safeParse({ ...base, roleArn: 'arn:aws:iam::123456789012:role/hypervibe/someone-else' }).success).toBe(false);
  });
});
