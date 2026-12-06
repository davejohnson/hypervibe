import { GetRoleCommand, IAMClient, ListAttachedRolePoliciesCommand, NoSuchEntityException } from '@aws-sdk/client-iam';
import { DescribeKeyCommand, KMSClient, ListKeysCommand } from '@aws-sdk/client-kms';
import { GetBucketPolicyCommand, GetBucketVersioningCommand, GetPublicAccessBlockCommand, S3Client } from '@aws-sdk/client-s3';
import { inspectAwsStateName } from './aws-project-state.js';

function notFound(error: unknown, name: string) {
  const native = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return native?.name === name && native.$metadata?.httpStatusCode === 404;
}

async function keyAbsent(kms: KMSClient, account: string, region: string, bucket: string) {
  const seen = new Set<string>();
  let Marker: string | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await kms.send(new ListKeysCommand({ Marker, Limit: 100 }));
    if (!Array.isArray(result.Keys)) return false;
    for (const key of result.Keys) {
      if (!key.KeyId || key.KeyArn !== `arn:aws:kms:${region}:${account}:key/${key.KeyId}`) return false;
      const { KeyMetadata: actual } = await kms.send(new DescribeKeyCommand({ KeyId: key.KeyArn }));
      if (!actual || actual.Arn !== key.KeyArn || actual.AWSAccountId !== account || actual.Description === 'Hypervibe infrastructure state for ' + bucket) return false;
    }
    if (result.Truncated === false && !result.NextMarker) return true;
    if (!result.Truncated || !result.NextMarker || seen.has(result.NextMarker)) return false;
    Marker = result.NextMarker;
    seen.add(Marker);
  }
  return false;
}

async function attachmentAbsent(iam: IAMClient, role: string, policy: string) {
  const seen = new Set<string>();
  let Marker: string | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await iam.send(new ListAttachedRolePoliciesCommand({ RoleName: role, Marker }));
    if (!Array.isArray(result.AttachedPolicies) || result.AttachedPolicies.some(entry => !entry.PolicyArn || entry.PolicyArn === policy)) return false;
    if (result.IsTruncated === false && !result.Marker) return true;
    if (!result.IsTruncated || !result.Marker || seen.has(result.Marker)) return false;
    Marker = result.Marker;
    seen.add(Marker);
  }
  return false;
}

export async function inspectAwsMissingStoreResources(account: string, region: string, bucket: string, roleName: string,
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }, creates: string[]): Promise<'absent' | 'unknown'> {
  const names = new Set(creates);
  const s3 = new S3Client({ region, credentials }), iam = new IAMClient({ region, credentials }), kms = new KMSClient({ region, credentials });
  const input = { Bucket: bucket, ExpectedBucketOwner: account };
  try {
    const missingBucket = names.delete('aws_s3_bucket.state');
    if (missingBucket && await inspectAwsStateName(account, region, bucket, credentials) !== 'absent') return 'unknown';
    const missingRole = names.delete('aws_iam_role.management');
    if (missingRole) {
      try { await iam.send(new GetRoleCommand({ RoleName: roleName })); return 'unknown'; }
      catch (error) {
        const missing = (error instanceof NoSuchEntityException && error.$metadata?.httpStatusCode === 404)
          || notFound(error, 'NoSuchEntityException')
          || notFound(error, 'NoSuchEntity');
        if (!missing) return 'unknown';
      }
    }
    if (names.delete('aws_iam_role_policy_attachment.management') && !missingRole &&
      !await attachmentAbsent(iam, roleName, `arn:aws:iam::${account}:policy/hypervibe/hypervibe-deploy`)) return 'unknown';
    if (names.delete('aws_s3_bucket_versioning.state') && !missingBucket) {
      const version = await s3.send(new GetBucketVersioningCommand(input));
      if (version.$metadata.httpStatusCode !== 200 || version.Status !== undefined || version.MFADelete !== undefined) return 'unknown';
    }
    if (names.delete('aws_s3_bucket_public_access_block.state') && !missingBucket) {
      try { await s3.send(new GetPublicAccessBlockCommand(input)); return 'unknown'; }
      catch (error) { if (!notFound(error, 'NoSuchPublicAccessBlockConfiguration')) return 'unknown'; }
    }
    if (names.delete('aws_s3_bucket_policy.state') && !missingBucket) {
      try { await s3.send(new GetBucketPolicyCommand(input)); return 'unknown'; }
      catch (error) { if (!notFound(error, 'NoSuchBucketPolicy')) return 'unknown'; }
    }
    if (names.delete('aws_kms_key.state') && !await keyAbsent(kms, account, region, bucket)) return 'unknown';
    return names.size ? 'unknown' : 'absent';
  } catch { return 'unknown'; }
  finally { s3.destroy(); iam.destroy(); kms.destroy(); }
}
