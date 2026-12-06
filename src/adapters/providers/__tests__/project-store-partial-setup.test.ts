import { GetRoleCommand, IAMClient, NoSuchEntityException } from '@aws-sdk/client-iam';
import { GetBucketPolicyCommand, GetBucketTaggingCommand, NoSuchBucket, S3Client } from '@aws-sdk/client-s3';
import { DescribeKeyCommand, KMSClient, ListKeysCommand } from '@aws-sdk/client-kms';
import { afterEach, expect, it, vi } from 'vitest';
import { inspectAzureStateNames } from '../azure/tofu/azure-project-state.js';
import { AZURE_SCOPES } from '../azure/azure-ops.client.js';
import { inspectGoogleStateNames } from '../gcp/tofu/gcp-project-state.js';
import { inspectAwsMissingStoreResources } from '../aws/tofu/aws-project-store-availability.js';

const bucket = 'hv-state-' + 'a'.repeat(24);
const account = '111122223333', region = 'us-east-1', credentials = { accessKeyId: 'test', secretAccessKey: 'test' };
const azure = { provider: 'azure' as const, tenant: '11111111-1111-4111-8111-111111111111', subscription: '22222222-2222-4222-8222-222222222222',
  resourceGroup: 'hv-site', account: 'hvst' + 'a'.repeat(20), vault: 'hv-st-' + 'a'.repeat(18) };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('checks the active and soft-deleted Azure key before retrying creation in a retained vault', async () => {
  const get = vi.fn(async (scope: string) => { expect(scope).toBe(AZURE_SCOPES.vault); return 'fixture'; });
  const read = vi.fn<typeof fetch>();
  const missing = () => Response.json({ error: { code: 'KeyNotFound' } }, { status: 404 });
  const probe = () => inspectAzureStateNames(azure, { get, fetchImpl: read }, ['azurerm_key_vault_key.state']);
  read.mockResolvedValueOnce(missing()).mockResolvedValueOnce(missing());
  expect(await probe()).toBe('absent');
  expect(read.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/keys/engine', '/deletedkeys/engine']);
  read.mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json({ kid: 'old-key' }));
  expect(await probe()).toBe('unknown');
  read.mockResolvedValueOnce(Response.json({ error: { code: 'Forbidden' } }, { status: 403 }));
  expect(await probe()).toBe('unknown');
});

it('checks only the missing Google IAM member and regional tag binding and rejects an incomplete listing', async () => {
  const project = { provider: 'gcp' as const, bucket, project: 'my-project', region: 'us-central1' };
  const email = 'deploy@my-project.iam.gserviceaccount.com';
  const target = '//cloudkms.googleapis.com/projects/my-project/locations/us-central1/keyRings/' + bucket;
  let occupied = false, malformed = false;
  const read = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tagKeys')) return Response.json({ tagKeys: [{ parent: 'projects/123', name: 'tagKeys/1', shortName: bucket }] });
    if (url.pathname.endsWith('/tagValues')) return Response.json({ tagValues: [{ parent: 'tagKeys/1', name: 'tagValues/2', shortName: 'private' }] });
    if (url.pathname.endsWith('/tagBindings')) {
      expect(url.hostname).toBe('us-central1-cloudresourcemanager.googleapis.com');
      expect(url.searchParams.get('parent')).toBe(target);
      if (!url.searchParams.has('pageToken')) return Response.json({ nextPageToken: 'next' });
      return Response.json(malformed ? { tagBindings: false } : occupied ? { tagBindings: [{ parent: target, tagValue: 'tagValues/2' }] } : {});
    }
    expect(url.pathname).toBe('/storage/v1/b/' + bucket + '/iam');
    return Response.json({ kind: 'storage#policy', resourceId: 'projects/_/buckets/' + bucket, etag: 'nonempty', bindings: [] });
  });
  vi.stubGlobal('fetch', read);
  const probe = () => inspectGoogleStateNames(project, 'token', '123', ['google_storage_bucket_iam_member.state', 'google_tags_location_tag_binding.ring'], email);
  expect(await probe()).toBe('absent');
  occupied = true; expect(await probe()).toBe('present');
  malformed = true; expect(await probe()).toBe('unknown');
});

it('checks the missing S3 subresource and all regional KMS keys before repeating a partial AWS setup', async () => {
  const s3 = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    expect(command).toBeInstanceOf(GetBucketPolicyCommand);
    expect(command.input).toMatchObject({ Bucket: bucket, ExpectedBucketOwner: account });
    throw { name: 'NoSuchBucketPolicy', $metadata: { httpStatusCode: 404 } };
  });
  let description = 'other';
  const kms = vi.spyOn(KMSClient.prototype, 'send').mockImplementation(async command => {
    const arn = 'arn:aws:kms:' + region + ':' + account + ':key/one';
    if (command instanceof ListKeysCommand) return command.input.Marker ? { Truncated: false, Keys: [{ KeyId: 'one', KeyArn: arn }] } : { Truncated: true, Keys: [], NextMarker: 'more' };
    expect(command).toBeInstanceOf(DescribeKeyCommand);
    return { KeyMetadata: { AWSAccountId: account, Arn: arn, Description: description } };
  });
  const probe = () => inspectAwsMissingStoreResources(account, region, bucket, 'management', credentials, ['aws_s3_bucket_policy.state', 'aws_kms_key.state']);
  expect(await probe()).toBe('absent');
  expect(kms).toHaveBeenCalledTimes(3);
  description = 'Hypervibe infrastructure state for ' + bucket; expect(await probe()).toBe('unknown');
  s3.mockRejectedValueOnce({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  expect(await probe()).toBe('unknown');
});

it('treats AWS SDK v3 IAM NoSuchEntityException and S3 NoSuchBucket as absent during first project store setup', async () => {
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    expect(command).toBeInstanceOf(GetBucketTaggingCommand);
    throw new NoSuchBucket({ $metadata: { httpStatusCode: 404 }, message: 'The specified bucket does not exist' });
  });
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation(async command => {
    expect(command).toBeInstanceOf(GetRoleCommand);
    throw new NoSuchEntityException({ $metadata: { httpStatusCode: 404 }, message: 'The role cannot be found.' });
  });
  vi.spyOn(KMSClient.prototype, 'send').mockImplementation(async command => {
    if (command instanceof ListKeysCommand) return { Truncated: false, Keys: [] };
    throw new Error('unexpected KMS call');
  });
  const creates = [
    'aws_iam_role.management',
    'aws_iam_role_policy_attachment.management',
    'aws_s3_bucket.state',
    'aws_s3_bucket_versioning.state',
    'aws_s3_bucket_public_access_block.state',
    'aws_s3_bucket_policy.state',
    'aws_kms_key.state',
  ];
  expect(await inspectAwsMissingStoreResources(account, region, bucket, 'hv-manage-' + 'a'.repeat(24), credentials, creates)).toBe('absent');
});
