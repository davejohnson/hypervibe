import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { GetBucketTaggingCommand, S3Client } from '@aws-sdk/client-s3';
import type { OwnerVault } from '../../../../domain/plan/owner-state.contract.js';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { AwsSignInSession } from '../aws-signin.client.js';

type AwsVault = Extract<OwnerVault, { provider: 'aws' }>;
export type AwsVaultSetup = Pick<AwsVault, 'account' | 'region' | 'bucket'> & { alias: string; marker: string; principal: string };
const records = ['s3:GetObject*', 's3:Put*', 's3:Delete*', 's3:RestoreObject', 's3:AbortMultipartUpload', 's3:ListBucket*'];
const cryptography = ['kms:Decrypt', 'kms:Encrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*'];
export function buildAwsOwnerVault(setup: AwsVaultSetup): EngineConfiguration {
  const { account, region, bucket, alias, marker, principal } = setup;
  const tags = { 'managed-by': 'hypervibe', purpose: 'owner-state', 'owner-scope': marker };
  const bucketArn = 'arn:aws:s3:::' + bucket;
  const bucketRef = '${aws_s3_bucket.owner.id}';
  const root = 'arn:aws:iam::' + account + ':root';
  const protect = { prevent_destroy: true };
  const keyPolicy = { Version: '2012-10-17', Statement: [
    { Sid: 'AccountAdministrators', Effect: 'Allow', Principal: { AWS: root }, Action: 'kms:*', Resource: '*' },
    { Sid: 'OwnerJournal', Effect: 'Allow', Principal: { AWS: principal },
      Action: [...cryptography, 'kms:DescribeKey', 'kms:GetKeyPolicy', 'kms:ListResourceTags'], Resource: '*' },
    { Sid: 'OnlyOwnerCanUseJournalKey', Effect: 'Deny', Principal: '*', Action: cryptography, Resource: '*',
      Condition: { ArnNotEquals: { 'aws:PrincipalArn': principal } } },
  ] };
  const policy = { Version: '2012-10-17', Statement: [
    { Sid: 'OwnerJournal', Effect: 'Allow', Principal: { AWS: principal }, Action: 's3:*', Resource: [bucketArn, bucketArn + '/*'] },
    { Sid: 'OnlyOwnerCanUseJournal', Effect: 'Deny', Principal: '*', Action: records, Resource: [bucketArn, bucketArn + '/*'],
      Condition: { ArnNotEquals: { 'aws:PrincipalArn': principal } } },
  ] };
  const resource = {
    aws_kms_key: { owner: { description: 'Hypervibe owner journal', enable_key_rotation: true, tags, policy: JSON.stringify(keyPolicy), lifecycle: protect,
      // A partial apply must leave the deterministic bucket visible before AWS can allocate a new key ID.
      depends_on: ['aws_s3_bucket_versioning.owner', 'aws_s3_bucket_public_access_block.owner'] } },
    aws_kms_alias: { owner: { name: alias, target_key_id: '${aws_kms_key.owner.key_id}', lifecycle: protect } },
    aws_s3_bucket: { owner: { bucket, force_destroy: false, tags, lifecycle: protect } },
    aws_s3_bucket_versioning: { owner: { bucket: bucketRef, versioning_configuration: [{ status: 'Enabled' }] } },
    aws_s3_bucket_public_access_block: { owner: { bucket: bucketRef, block_public_acls: true, block_public_policy: true,
      ignore_public_acls: true, restrict_public_buckets: true } },
    aws_s3_bucket_policy: { owner: { bucket: bucketRef, policy: JSON.stringify(policy),
      depends_on: ['aws_s3_bucket_versioning.owner', 'aws_s3_bucket_public_access_block.owner'] } },
  };
  return { files: { 'owner.tf.json': { provider: { aws: [{ region, allowed_account_ids: [account] }] }, resource } },
    resources: Object.fromEntries(Object.keys(resource).map(type => [type + '.owner', { actionId: 'owner-state:setup-vault', kind: 'storage',
      name: bucket, billable: true, dataBearing: true, requiresConfirm: true }])) };
}

/** S3's generic HEAD errors cannot establish absence. Read named S3/KMS errors, under the reviewed account. */
export async function locateAwsOwnerVault(setup: AwsVaultSetup, session: Pick<AwsSignInSession,'accessKeyId'|'secretAccessKey'> & { sessionToken?: string }):
Promise<AwsVault | 'absent' | 'unknown'> {
  const s3 = new S3Client({ region: setup.region, credentials: session });
  const kms = new KMSClient({ region: setup.region, credentials: session });
  try {
    const [tags, key] = await Promise.all([
      s3.send(new GetBucketTaggingCommand({ Bucket: setup.bucket, ExpectedBucketOwner: setup.account })).then(
        r => r.TagSet?.some(t => t.Key === 'owner-scope' && t.Value === setup.marker) ? 'owned' : 'unknown',
        e => e?.name === 'NoSuchBucket' ? 'absent' : 'unknown'),
      kms.send(new DescribeKeyCommand({ KeyId: setup.alias })).then(r => r.KeyMetadata?.AWSAccountId === setup.account
        && r.KeyMetadata.Enabled && r.KeyMetadata.KeyUsage === 'ENCRYPT_DECRYPT' && r.KeyMetadata.Arn ? r.KeyMetadata.Arn : 'unknown',
        e => e?.name === 'NotFoundException' ? 'absent' : 'unknown'),
    ]);
    if (tags === 'absent' && key === 'absent') return 'absent';
    if (tags !== 'owned' || !key.startsWith('arn:aws:kms:' + setup.region + ':' + setup.account + ':key/')) return 'unknown';
    return { provider: 'aws', region: setup.region, account: setup.account, bucket: setup.bucket, key };
  } finally { s3.destroy(); kms.destroy(); }
}
