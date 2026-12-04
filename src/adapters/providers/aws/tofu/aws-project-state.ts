import { GetBucketTaggingCommand, S3Client } from '@aws-sdk/client-s3';
import { isDeepStrictEqual } from 'node:util';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { AWS_PATH, DEPLOY_POLICY, LOCAL_USER } from '../aws-setup.client.js';
import type { ProjectStore } from '../../../../domain/spec/project-engine-state.js';
import { projectStoreRows, projectStoreTags, requireStoreEvidence } from '../../project-store-evidence.js';

type Store = Extract<ProjectStore, { provider: 'aws' }>;
const cryptoActions = ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'];
const tags = { 'managed-by': 'hypervibe', purpose: 'project-engine-state' };

const managementPath = '/hypervibe/management/';
export function awsProjectManagementRoleName(bucket: string) {
  requireStoreEvidence(/^hv-state-[a-f0-9]{24}$/.test(bucket));
  return 'hv-manage-' + bucket.slice('hv-state-'.length);
}
export function awsProjectManagementRoleArn(account: string, bucket: string) {
  requireStoreEvidence(/^\d{12}$/.test(account));
  return `arn:aws:iam::${account}:role${managementPath}${awsProjectManagementRoleName(bucket)}`;
}

function policies(account: string, bucket: string) {
  const arn = `arn:aws:iam::${account}:`;
  const role = awsProjectManagementRoleArn(account, bucket);
  const bucketArn = 'arn:aws:s3:::' + bucket;
  // AWS evaluates PrincipalArn as the IAM role ARN for role sessions. Identity
  // Center owns both reserved paths (us-east-1 omits the region component).
  const workforce = [arn + 'user/*', arn + 'role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_*',
    arn + 'role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_*'];
  const trust = { Version: '2012-10-17', Statement: [
    { Sid: 'AuthorizedOperators', Effect: 'Allow', Principal: { AWS: arn + 'root' }, Action: 'sts:AssumeRole',
      Condition: { ArnLike: { 'aws:PrincipalArn': workforce }, ArnNotEquals: { 'aws:PrincipalArn': arn + 'user' + AWS_PATH + LOCAL_USER } } },
  ] };
  const onlyRole = { ArnNotEquals: { 'aws:PrincipalArn': role } };
  const outside = { ArnNotLike: { 'aws:PrincipalArn': [arn + 'root', ...workforce, role] } };
  const key = { Version: '2012-10-17', Statement: [
    { Sid: 'KeyAdministration', Effect: 'Allow', Principal: { AWS: arn + 'root' }, Action: 'kms:*', Resource: '*' },
    { Sid: 'ProjectEncryption', Effect: 'Allow', Principal: { AWS: role }, Action: ['kms:GenerateDataKey', 'kms:Decrypt', 'kms:DescribeKey'], Resource: '*' },
    { Sid: 'OnlyProjectDataKey', Effect: 'Deny', Principal: '*', Action: cryptoActions, Resource: '*', Condition: onlyRole },
    { Sid: 'ExcludeWorkloadControl', Effect: 'Deny', Principal: '*', Action: 'kms:*', Resource: '*', Condition: outside },
  ] };
  const objects = { Version: '2012-10-17', Statement: [
    { Sid: 'OnlyProjectStateContents', Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: bucketArn + '/*', Condition: onlyRole },
    { Sid: 'ExcludeWorkloadControl', Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: [bucketArn, bucketArn + '/*'], Condition: outside },
    // The management role also carries s3:* for the application's ordinary buckets.
    { Sid: 'ProtectStateBucketSettings', Effect: 'Deny', Principal: '*', NotAction: ['s3:ListBucket', 's3:ListBucketVersions', 's3:GetBucketLocation'],
      Resource: bucketArn, Condition: { ArnEquals: { 'aws:PrincipalArn': role } } },
  ] };
  return { objects, key, trust };
}

export function awsProjectStoreConfiguration(account: string, region: string, bucket: string): EngineConfiguration {
  const protect = [{ prevent_destroy: true }], ref = '${aws_s3_bucket.state.id}';
  const { objects, key, trust } = policies(account, bucket);
  const resource = {
    aws_iam_role: { management: { name: awsProjectManagementRoleName(bucket), path: managementPath, tags,
      assume_role_policy: JSON.stringify(trust), lifecycle: protect } },
    aws_iam_role_policy_attachment: { management: { role: '${aws_iam_role.management.name}', policy_arn: `arn:aws:iam::${account}:policy${AWS_PATH}${DEPLOY_POLICY}` } },
    aws_s3_bucket: { state: { bucket, force_destroy: false, tags, lifecycle: protect } },
    aws_s3_bucket_versioning: { state: { bucket: ref, versioning_configuration: [{ status: 'Enabled' }] } },
    aws_s3_bucket_public_access_block: { state: { bucket: ref, block_public_acls: true, block_public_policy: true, ignore_public_acls: true, restrict_public_buckets: true } },
    aws_s3_bucket_policy: { state: { bucket: ref, policy: JSON.stringify(objects),
      depends_on: ['aws_iam_role_policy_attachment.management', 'aws_s3_bucket_versioning.state', 'aws_s3_bucket_public_access_block.state'] } },
    // If a create loses its response, the named bucket already exists and prevents another key allocation.
    aws_kms_key: { state: { description: 'Hypervibe infrastructure state for ' + bucket, key_usage: 'ENCRYPT_DECRYPT', is_enabled: true, enable_key_rotation: true, tags,
      policy: JSON.stringify(key), lifecycle: protect, depends_on: ['aws_s3_bucket_policy.state'] } },
  };
  return { files: { 'project-state.tf.json': { provider: { aws: [{ region, allowed_account_ids: [account] }] }, resource } },
    resources: Object.fromEntries(Object.entries(resource).map(([type, entries]) => {
      const name = Object.keys(entries)[0]!;
      return [type + '.' + name, { actionId: 'project-state:setup', kind: 'storage', name: bucket, billable: name === 'state', dataBearing: name === 'state', requiresConfirm: true }];
    })) };
}

export async function inspectAwsStateName(account: string, region: string, bucket: string,
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }): Promise<'absent' | 'present' | 'unknown'> {
  const client = new S3Client({ region, credentials });
  try {
    await client.send(new GetBucketTaggingCommand({ Bucket: bucket, ExpectedBucketOwner: account }));
    return 'present';
  } catch (error) {
    const native = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (native.$metadata?.httpStatusCode === 404 && native.name === 'NoSuchBucket') return 'absent';
    return native.$metadata?.httpStatusCode === 404 && native.name === 'NoSuchTagSet' ? 'present' : 'unknown';
  } finally { client.destroy(); }
}

// AWS may use an array for a single IAM value and reorder actions or statements.
function normalizedPolicy(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(normalizedPolicy).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return items.length === 1 ? items[0] : items;
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b))
    .map(([key, item]) => [key, normalizedPolicy(item)]));
  return value;
}
function samePolicy(raw: unknown, expected: unknown) {
  if (typeof raw !== 'string') return false;
  try { return isDeepStrictEqual(normalizedPolicy(JSON.parse(raw)), normalizedPolicy(expected)); }
  catch { return false; }
}

export function awsProjectStoreFromState(account: string, region: string, bucket: string, raw: unknown): Store {
  const row = projectStoreRows(raw, 'aws', awsProjectStoreConfiguration(account, region, bucket));
  const native = row('aws_s3_bucket.state'), version = row('aws_s3_bucket_versioning.state'), access = row('aws_s3_bucket_public_access_block.state');
  const policy = row('aws_s3_bucket_policy.state'), key = row('aws_kms_key.state');
  const expected = policies(account, bucket);
  const management = row('aws_iam_role.management'), attachment = row('aws_iam_role_policy_attachment.management');
  const roleName = awsProjectManagementRoleName(bucket);
  requireStoreEvidence(management.name === roleName && management.id === roleName && management.arn === awsProjectManagementRoleArn(account, bucket) &&
    management.path === managementPath && projectStoreTags(management.tags) && samePolicy(management.assume_role_policy, expected.trust) &&
    attachment.role === roleName && attachment.policy_arn === `arn:aws:iam::${account}:policy${AWS_PATH}${DEPLOY_POLICY}`);
  requireStoreEvidence(projectStoreTags(native.tags) && projectStoreTags(key.tags) && native.bucket === bucket && native.id === bucket && native.arn === 'arn:aws:s3:::' + bucket && native.region === region &&
    native.force_destroy === false && version.bucket === bucket && Array.isArray(version.versioning_configuration) && version.versioning_configuration[0]?.status === 'Enabled' &&
    access.bucket === bucket && ['block_public_acls','block_public_policy','ignore_public_acls','restrict_public_buckets'].every(field => access[field] === true) &&
    policy.bucket === bucket && samePolicy(policy.policy, expected.objects));
  const keyId = key.key_id;
  requireStoreEvidence(typeof keyId === 'string' && /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(keyId) && key.id === keyId &&
    key.arn === `arn:aws:kms:${region}:${account}:key/${keyId}` && key.is_enabled === true && key.key_usage === 'ENCRYPT_DECRYPT' &&
    key.enable_key_rotation === true && key.description === 'Hypervibe infrastructure state for ' + bucket && samePolicy(key.policy, expected.key));
  return { provider: 'aws', account, region, bucket, key: String(key.arn) };
}
