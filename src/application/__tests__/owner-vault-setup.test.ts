import { afterEach, describe, expect, it, vi } from 'vitest';
import * as awsVault from '../../adapters/providers/aws/tofu/aws-owner-vault.js';
import { cloudEngineFor } from '../cloud-engines.js';
import * as authority from '../owner-vault-access.js';
import * as signIn from '../aws-sign-in.js';
import { buildAzureOwnerVault, exactAzureOwnerDeployment, locateAzureOwnerVault } from '../../adapters/providers/azure/tofu/azure-owner-vault.js';
import { exactVaultCreates } from '../owner-vault-setup.js';
import type { OwnerVault } from '../../domain/plan/owner-state.contract.js';

const vault: Extract<OwnerVault,{provider:'azure'}> = { provider: 'azure', tenant: '11111111-1111-1111-1111-111111111111',
  subscription: '22222222-2222-2222-2222-222222222222', resourceGroup: 'hv-owner-project', storageAccount: 'hvownerexample', container: 'owner-state',
  vault: 'hv-owner-example', key: 'owner-state' };
const marker = '1'.repeat(24);
const owner = '33333333-3333-3333-3333-333333333333';

describe('owner storage setup', () => {
  afterEach(() => vi.restoreAllMocks());

  it('prepares AWS storage in the selected account and requires a matching human sign-in for setup', async () => {
    const accountId = '123456789012', region = 'us-west-2';
    const principal = 'arn:aws:iam::' + accountId + ':user/hypervibe/hypervibe-local';
    const connection = { accountId, region: 'us-east-1', roleArn: 'arn:aws:iam::' + accountId + ':role/hypervibe/hypervibe-deploy',
      accessKeyId: 'synthetic-test-access', secretAccessKey: 'synthetic-test-secret'.repeat(2) };
    const ctx = { repos: { connections: { findBestVerifiedMatch: () => ({ credentialsEncrypted: 'ciphertext' }) } },
      secretStore: { decryptObject: () => connection } };
    const params = { project: { id: 'project-id', name: 'app' }, environmentName: 'dev',
      spec: { environments: { dev: { hosting: { provider: 'aws', region } } } } };
    const owner = vi.spyOn(authority, 'resolveOwnerAuthority').mockResolvedValue({ scope: { repositoryId: '98765' }, principal,
      principalId: 'owner-id', auth: { env: { AWS_ACCESS_KEY_ID: connection.accessKeyId, AWS_SECRET_ACCESS_KEY: connection.secretAccessKey } } } as never);
    vi.spyOn(awsVault, 'locateAwsOwnerVault').mockResolvedValue('absent');
    const sign = vi.spyOn(signIn, 'signInToAws').mockResolvedValue({ status: 'signed_in', session: { ...connection, accountId: '222222222222',
      identityArn: principal, expiresAt: '', sessionToken: 'synthetic-session' } });
    const engine = cloudEngineFor(params.spec as never, 'dev')!;
    const prepared = await engine.prepareOwnerVault!(ctx as never, params as never, 'owner/app', { id: 'env-id' } as never);
    if ('blocked' in prepared) throw new Error(prepared.blocked);
    expect(owner).toHaveBeenCalledWith(ctx, { project: 'app', repository: 'owner/app', target: { provider: 'aws', account: accountId, region } });
    expect(prepared.environmentId).toBe('env-id');
    expect(sign).not.toHaveBeenCalled();
    await expect(prepared.administrator()).resolves.toMatchObject({ blocked: expect.stringContaining('different account') });
    sign.mockResolvedValue({ status: 'signed_in', session: { ...connection, identityArn: principal, expiresAt: '', sessionToken: 'synthetic-session' } });
    await expect(prepared.administrator()).resolves.toMatchObject({ env: { AWS_REGION: region, AWS_SESSION_TOKEN: 'synthetic-session' } });
  });

  it('requests a private Azure group, version history, key and only the two data roles for the signed-in human', () => {
    const config = buildAzureOwnerVault(vault, marker, 'centralus', owner);
    const tf = config.files['owner.tf.json'] as { resource: {restapi_object: {owner: Record<string,string>}} };
    const request = tf.resource.restapi_object.owner;
    const spec = JSON.parse(request.data!);
    const [group, child] = spec.properties.template.resources;
    expect(group).toMatchObject({ type: 'Microsoft.Resources/resourceGroups', name: vault.resourceGroup, tags: { 'owner-scope': marker } });
    expect(spec.properties.mode).toBe('Incremental');
    expect(child.resourceGroup).toBe(group.name);
    const [account, history, container, keyVault, key, ...roles] = child.properties.template.resources;
    expect(account.properties).toMatchObject({ allowSharedKeyAccess: false, allowBlobPublicAccess: false });
    expect(history.properties.isVersioningEnabled).toBe(true);
    expect(container.properties.publicAccess).toBe('None');
    expect(keyVault.properties).toMatchObject({ enableRbacAuthorization: true, enablePurgeProtection: true });
    expect(key.properties.keyOps).toContain('wrapKey');
    expect(roles.map((role: {properties:{principalId:string}}) => role.properties.principalId)).toEqual([owner,owner]);
    expect(roles.every((role: {properties:{principalType:string}}) => role.properties.principalType === 'User')).toBe(true);
    const change = { address: 'restapi_object.owner', type: 'restapi_object', change: { before: null, after: request, actions: ['create'] } };
    const raw = { resource_changes: [change] };
    expect(exactVaultCreates(raw,config) && exactAzureOwnerDeployment(raw,config)).toBe(true);
    expect(exactAzureOwnerDeployment({ resource_changes: [{ ...change, change: { after: { ...request, data: '{}' } } }] },config)).toBe(false);
    expect(exactVaultCreates({resource_changes:[{...change, change:{...change.change,actions:['delete','create']}}]},config)).toBe(false);
    expect(exactVaultCreates({resource_changes:[change,change]},config)).toBe(false);
  });
  it('keeps partial, inaccessible, and occupied Azure destinations distinct from verified absence', async () => {
    async function check(groupStatus: number, groupCode: string, available: boolean) {
      const query = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const endpoint = String(url);
        expect(init?.redirect).toBe('error');
        if (init?.method === 'POST') return Response.json({ nameAvailable: available });
        if (endpoint.includes('/resourceGroups/')) return Response.json(groupStatus === 200 ? { id: new URL(endpoint).pathname } : { error: {code: groupCode} }, {status: groupStatus});
        return Response.json({error:{code:'DeploymentNotFound'}},{status:404});
      });
      return locateAzureOwnerVault(vault,'synthetic-token',query);
    }
    expect(await check(403,'AuthorizationFailed',true)).toBe('unknown');
    expect(await check(200,'',true)).toBe('unknown');
    expect(await check(404,'ResourceGroupNotFound',false)).toBe('unknown');
    expect(await check(404,'ResourceGroupNotFound',true)).toBe('absent');
  });
  it('restricts S3 writes and KMS use to the local IAM owner, even when a runtime role has an account permission', () => {
    const principal = 'arn:aws:iam::123456789012:user/hypervibe/hypervibe-local';
    const cfg = awsVault.buildAwsOwnerVault({account:'123456789012',region:'us-east-1',bucket:'hv-owner-project',alias:'alias/hv-owner-example',marker,principal});
    const file = cfg.files['owner.tf.json'] as {resource:{aws_s3_bucket_policy:{owner:{policy:string}},aws_kms_key:{owner:{policy:string}}}};
    expect(file.resource.aws_kms_key.owner).toMatchObject({ depends_on: expect.arrayContaining(['aws_s3_bucket_versioning.owner']) });
    const policies = [file.resource.aws_s3_bucket_policy.owner,file.resource.aws_kms_key.owner].map(x=>JSON.parse(x.policy).Statement);
    for (const statements of policies) expect(statements.find((row: {Effect:string})=>row.Effect === 'Deny')).toMatchObject({ Principal:'*',Condition:{ArnNotEquals:{'aws:PrincipalArn':principal}} });
    expect(policies[0].find((row: {Effect:string})=>row.Effect==='Deny').Action).toContain('s3:Delete*');
    expect(policies[1].find((row: {Effect:string})=>row.Effect==='Deny').Action).toContain('kms:GenerateDataKey*');
  });
});
