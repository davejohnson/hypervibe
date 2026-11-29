import { afterEach, describe, expect, it, vi } from 'vitest';
import { GetBucketTaggingCommand, S3Client } from '@aws-sdk/client-s3';
import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { discoverOwnerVault } from '../owner-vault-discovery.js';
import * as authority from '../owner-vault-access.js';
import type { CommandContext } from '../context.js';

// Names captured from the original setup formulas for GitHub repository 42, project demo.
const marker = 'd3b4efc6917e497a70de2002';
const project = 'demo', repository = 'owner/app';
const ctx = { get repos() { throw new Error('There is no local project on this device.'); } } as unknown as CommandContext;
function signedIn() {
  return vi.spyOn(authority, 'resolveOwnerAuthority').mockResolvedValue({ scope: { repositoryId: '42' },
    principal: 'owner@example.org', principalId: '123456', googleToken: 'synthetic-owner',
    auth: { env: { AWS_ACCESS_KEY_ID: 'example', AWS_SECRET_ACCESS_KEY: 'synthetic' } },
    azureCredential: { getToken: async () => ({ token: 'synthetic-owner' }) } } as never);
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('locating the existing owner journal from an empty workspace', () => {
  it.each(['existing', 'unreadable', 'absent'] as const)('reports an %s AWS journal using only named read operations', async outcome => {
    signedIn();
    const account = '123456789012', region = 'us-west-2';
    const bucket = 'hv-owner-' + account + '-' + marker;
    const key = 'arn:aws:kms:us-west-2:123456789012:key/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
      expect(command).toBeInstanceOf(GetBucketTaggingCommand);
      expect(command.input).toEqual({ Bucket: bucket, ExpectedBucketOwner: account });
      if (outcome !== 'existing') throw Object.assign(new Error(), { name: outcome === 'absent' ? 'NoSuchBucket' : 'AccessDenied' });
      return { TagSet: [{ Key: 'owner-scope', Value: marker }] };
    });
    vi.spyOn(KMSClient.prototype, 'send').mockImplementation(async command => {
      expect(command).toBeInstanceOf(DescribeKeyCommand);
      expect(command.input).toEqual({ KeyId: 'alias/hv-owner-' + marker });
      if (outcome === 'absent') throw Object.assign(new Error(), { name: 'NotFoundException' });
      return { KeyMetadata: { AWSAccountId: account, Enabled: true, KeyUsage: 'ENCRYPT_DECRYPT', Arn: key } };
    });
    const result = await discoverOwnerVault(ctx, { project, repository, target: { provider: 'aws', account, region } });
    expect(result).toEqual(outcome === 'existing' ? { vault: { provider: 'aws', account, region, key, bucket } }
      : { blocked: expect.stringContaining(outcome === 'absent' ? 'absent' : 'could not confirm') });
  });

  it('finds the existing GCP vault at the selected regional ring under the verified native project number', async () => {
    signedIn();
    const bucket = 'hv-owner-12345-' + marker;
    const ring = 'projects/demo-project/locations/us-east1/keyRings/hv-owner-' + marker;
    const key = ring + '/cryptoKeys/journal';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(init.method ?? 'GET').toBe('GET');
      expect(init.headers).toMatchObject({ authorization: 'Bearer synthetic-owner' });
      if (url.endsWith('/v3/projects/demo-project')) return Response.json({ projectId: 'demo-project', name: 'projects/12345', state: 'ACTIVE' });
      if (url.endsWith('/b/' + bucket)) return Response.json({ id: bucket, name: bucket, projectNumber: '12345' });
      if (url.endsWith('/' + ring)) return Response.json({ name: ring });
      if (url.endsWith('/' + key)) return Response.json({ name: key });
      if (url.includes('/denypolicies/') || url.includes('/tagKeys?')) return Response.json({});
      throw new Error('Unexpected cloud operation');
    }));
    await expect(discoverOwnerVault(ctx, { project, repository, target: { provider: 'gcp', project: 'demo-project', region: 'us-east1' } }))
      .resolves.toEqual({ vault: { provider: 'gcp', project: 'demo-project', bucket, key } });
  });

  it('resolves an Azure vault by subscription and tenant using only its existing owner group and deployment', async () => {
    signedIn();
    const subscription = '12345678-1234-4123-a123-123456789012', tenant = 'aaaaaaaa-bbbb-4ccc-addd-eeeeeeeeeeee';
    const resourceGroup = 'hv-owner-' + marker;
    const reads = vi.fn(async (url: string, init: RequestInit) => {
      const id = new URL(url).pathname;
      expect(init.method ?? 'GET').toBe('GET');
      expect(init.headers).toMatchObject({ Authorization: 'Bearer synthetic-owner' });
      expect(id.startsWith('/subscriptions/' + subscription + '/')).toBe(true);
      expect(id.endsWith('/' + resourceGroup)).toBe(true);
      return Response.json({ id, properties: { provisioningState: 'Succeeded' } });
    });
    vi.stubGlobal('fetch', reads);
    await expect(discoverOwnerVault(ctx, { project, repository, target: { provider: 'azure', subscription, tenant } })).resolves.toEqual({
      vault: { provider: 'azure', tenant, subscription, resourceGroup, storageAccount: 'hvownerc4c41ee2a67265f0e',
        container: 'owner-state', vault: 'hv-owner-c4c41ee2a67265f', key: 'owner-state' } });
    expect(reads).toHaveBeenCalledTimes(2);
  });
});
