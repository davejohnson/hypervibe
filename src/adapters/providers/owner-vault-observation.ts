import { googleOwnerStorageDeny, googleOwnerKeyDeny } from './gcp/tofu/gcp-owner-vault.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GetBucketLocationCommand, GetBucketPolicyCommand, GetBucketTaggingCommand, GetBucketVersioningCommand, GetPublicAccessBlockCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DescribeKeyCommand, GetKeyPolicyCommand, KMSClient, ListResourceTagsCommand } from '@aws-sdk/client-kms';
import { BlobServiceClient } from '@azure/storage-blob';
import type { OwnerAuthority } from './owner-vault-identity.js';
import type { OwnerVault } from '../../domain/plan/owner-state.contract.js';

const check: (value: unknown) => asserts value = value => { if (!value) throw new Error('Unverified owner vault.'); };
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const marked = (tags: Record<string, string> | undefined, expected: string) => tags?.['managed-by'] === 'hypervibe' && tags?.purpose === 'owner-state' && tags?.['owner-scope'] === expected;
const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) && value.every(v => typeof v === 'string') ? value : [];
async function read(url: string, token: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, redirect: 'error', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
  check(response.ok);
  const document = await response.json();
  check(typeof document === 'object' && document !== null && !Array.isArray(document));
  // Callers verify the native identity and every required response field before trusting it.
  return document as Record<string, any>;
}

/** No extra conditions may narrow the deny. An unconditional deny also covers credentials obtained
 * through an allow higher in the account hierarchy. */
function deniesOtherAwsPrincipals(policy: unknown, role: string, actions: string[], resource: string): boolean {
  const doc = policy as { Statement?: Array<Record<string, unknown>> };
  if (!Array.isArray(doc?.Statement)) return false;
  const denied = new Set<string>();
  for (const rule of doc.Statement) {
    const condition = rule.Condition;
    if (rule.Effect !== 'Deny' || !(rule.Principal === '*' || isDeepStrictEqual(rule.Principal, { AWS: '*' })) ||
      ![{'ArnNotEquals': {'aws:PrincipalArn': role}}, {'ArnNotLike': {'aws:PrincipalArn': role}}].some(expected => isDeepStrictEqual(condition, expected))
      || rule.NotAction || rule.NotResource || rule.NotPrincipal) continue;
    if (!strings(rule.Resource).some(r => r === '*' || r === resource)) continue;
    for (const action of strings(rule.Action)) denied.add(action.toLowerCase());
  }
  return actions.every(action => Array.from(denied).some(pattern => pattern === '*' || pattern === action.toLowerCase() ||
    /^[a-z0-9]+:[a-z0-9]*\*$/.test(pattern) && action.toLowerCase().startsWith(pattern.slice(0, -1))));
}

export async function inspectAwsOwnerVault(vault: Extract<OwnerVault,{provider:'aws'}>, owner: OwnerAuthority, marker: string, requireRecord: boolean) {
  const env = owner.auth.env;
  const config = { region: vault.region, credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY!, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) } };
  const s3 = new S3Client(config); const kms = new KMSClient(config);
  const bucket = { Bucket: vault.bucket, ExpectedBucketOwner: vault.account };
  try {
    const [location, version, access, tags, policy, key, keyPolicy, keyTags] = await Promise.all([
      s3.send(new GetBucketLocationCommand(bucket)), s3.send(new GetBucketVersioningCommand(bucket)), s3.send(new GetPublicAccessBlockCommand(bucket)),
      s3.send(new GetBucketTaggingCommand(bucket)), s3.send(new GetBucketPolicyCommand(bucket)), kms.send(new DescribeKeyCommand({ KeyId: vault.key })),
      kms.send(new GetKeyPolicyCommand({ KeyId: vault.key, PolicyName: 'default' })), kms.send(new ListResourceTagsCommand({ KeyId: vault.key })),
    ]);
    const guard = access.PublicAccessBlockConfiguration;
    check((location.LocationConstraint || 'us-east-1') === vault.region && version.Status === 'Enabled' && guard?.BlockPublicAcls && guard.IgnorePublicAcls && guard.BlockPublicPolicy && guard.RestrictPublicBuckets);
    check(marked(Object.fromEntries((tags.TagSet ?? []).map(t=>[t.Key!, t.Value!])), marker));
    check(!keyTags.Truncated && marked(Object.fromEntries((keyTags.Tags ?? []).map(t=>[t.TagKey!, t.TagValue!])), marker));
    const metadata = key.KeyMetadata;
    check(metadata?.Arn === vault.key && metadata.AWSAccountId === vault.account && metadata.KeyManager === 'CUSTOMER' && metadata.KeyState === 'Enabled'
      && metadata.KeySpec === 'SYMMETRIC_DEFAULT' && metadata.KeyUsage === 'ENCRYPT_DECRYPT');
    const bucketPolicy = JSON.parse(policy.Policy!);
    check(deniesOtherAwsPrincipals(bucketPolicy, owner.principal, ['s3:ListBucket','s3:PutBucketPolicy','s3:DeleteBucketPolicy','s3:PutBucketVersioning','s3:PutLifecycleConfiguration'], 'arn:aws:s3:::' + vault.bucket));
    check(deniesOtherAwsPrincipals(bucketPolicy, owner.principal, ['s3:PutObject','s3:DeleteObject','s3:DeleteObjectVersion','s3:GetObject','s3:GetObjectVersion','s3:RestoreObject','s3:AbortMultipartUpload'], 'arn:aws:s3:::' + vault.bucket + '/*'));
    check(deniesOtherAwsPrincipals(JSON.parse(keyPolicy.Policy!), owner.principal, ['kms:Decrypt', 'kms:Encrypt', 'kms:ReEncryptFrom','kms:ReEncryptTo','kms:GenerateDataKey','kms:GenerateDataKeyWithoutPlaintext'], '*'));
    if (requireRecord) {
      const record = await s3.send(new HeadObjectCommand({ ...bucket, Key: 'hypervibe/owner.tfstate' }));
      check(record.VersionId && record.VersionId !== 'null');
    }
    return digest(vault.account, vault.region, vault.bucket, metadata.KeyId, owner.principalId);
  } finally { s3.destroy(); kms.destroy(); }
}

async function googleDeny(projectNumber: string, token: string, ownerEmail: string, resource: string, location: string, required: string[]) {
  const parent = 'cloudresourcemanager.googleapis.com%2Fprojects%2F' + projectNumber;
  const base = 'https://iam.googleapis.com/v2/policies/' + parent + '/denypolicies';
  const listed = await read(base + '?pageSize=1000', token);
  check(Array.isArray(listed.policies) && !listed.nextPageToken);
  const applies = new Set<string>();
  for (const entry of listed.policies) {
    check(typeof entry.name === 'string' && entry.name.startsWith('policies/' + parent + '/denypolicies/') && !entry.name.includes('..'));
    const policy = await read('https://iam.googleapis.com/v2/' + entry.name, token);
    check(policy.name === entry.name && Array.isArray(policy.rules));
    for (const rule of policy.rules) {
      const deny = rule.denyRule;
      if (!deny || !strings(deny.deniedPrincipals).includes('principalSet://goog/public:all') ||
        !isDeepStrictEqual(strings(deny.exceptionPrincipals), ['principal://goog/subject/' + ownerEmail])
        || strings(deny.exceptionPermissions).length) continue;
      if (deny.denialCondition) {
        const expression = /^resource\.matchTagId\('(?:tagKeys\/)(\d+)',\s*'(?:tagValues\/)(\d+)'\)$/.exec(deny.denialCondition.expression);
        if (!expression) continue;
        const endpoint = location.toLowerCase() === 'global' ? 'cloudresourcemanager.googleapis.com' : location.toLowerCase() + '-cloudresourcemanager.googleapis.com';
        check(/^[a-z0-9-]+-cloudresourcemanager\.googleapis\.com$/.test(endpoint) || endpoint === 'cloudresourcemanager.googleapis.com');
        const tags = await read('https://' + endpoint + '/v3/effectiveTags?parent=' + encodeURIComponent(resource), token);
        check(!tags.nextPageToken && Array.isArray(tags.effectiveTags));
        if (!tags.effectiveTags.some((tag: {tagKey?:string;tagValue?:string}) => tag.tagKey === 'tagKeys/' + expression[1] && tag.tagValue === 'tagValues/' + expression[2])) continue;
      }
      for (const p of strings(deny.deniedPermissions)) applies.add(p);
    }
  }
  return required.every(p => applies.has(p) || applies.has(p.slice(0, p.lastIndexOf('.') + 1) + '*'));
}

export async function inspectGoogleOwnerVault(vault: Extract<OwnerVault,{provider:'gcp'}>, owner: OwnerAuthority, marker: string, requireRecord: boolean) {
  const token = owner.googleToken!;
  const [project, bucket, key, keyPolicy] = await Promise.all([
    read('https://cloudresourcemanager.googleapis.com/v3/projects/' + vault.project, token),
    read('https://storage.googleapis.com/storage/v1/b/' + vault.bucket, token),
    read('https://cloudkms.googleapis.com/v1/' + vault.key, token),
    read('https://cloudkms.googleapis.com/v1/' + vault.key + ':getIamPolicy', token),
  ]);
  const number = /^projects\/(\d+)$/.exec(String(project.name))?.[1];
  check(number && project.projectId === vault.project && project.state === 'ACTIVE' && bucket.projectNumber === number && bucket.name === vault.bucket && bucket.id === vault.bucket);
  check(bucket.versioning?.enabled && bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled && bucket.iamConfiguration?.publicAccessPrevention === 'enforced'
    && marked(bucket.labels, marker) && bucket.timeCreated && marked(key.labels, marker) && key.name === vault.key && key.purpose === 'ENCRYPT_DECRYPT'
    && key.primary?.state === 'ENABLED' && key.createTime);
  check(Array.isArray(keyPolicy.bindings) && keyPolicy.bindings.some((binding: {role:string; members?:string[];condition?:unknown}) =>
    binding.role === 'roles/cloudkms.cryptoKeyEncrypterDecrypter' && !binding.condition && isDeepStrictEqual(binding.members, ['user:' + owner.principal])));
  const [bucketDenied, keyDenied] = await Promise.all([
    googleDeny(number, token, owner.principal, '//storage.googleapis.com/projects/_/buckets/' + vault.bucket, bucket.location,
      googleOwnerStorageDeny),
    googleDeny(number, token, owner.principal, '//cloudkms.googleapis.com/' + vault.key.split('/cryptoKeys/')[0], vault.key.split('/')[3]!,
      googleOwnerKeyDeny),
  ]);
  check(bucketDenied && keyDenied);
  if (requireRecord) {
    const object = await read('https://storage.googleapis.com/storage/v1/b/' + vault.bucket + '/o/hypervibe%2Fowner%2Fdefault.tfstate?fields=bucket,name,generation', token);
    check(object.bucket === vault.bucket && object.name === 'hypervibe/owner/default.tfstate' && /^[1-9][0-9]*$/.test(object.generation));
  }
  return digest(number, vault.bucket, bucket.timeCreated, vault.key, key.createTime, owner.principalId);
}

export async function azureOwnerAccess(scope: string, token: string, service: 'storage' | 'keyvault', ownerId: string) {
  const url = 'https://management.azure.com' + scope + '/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&$filter=atScope()';
  const assignments = await read(url, token);
  check(Array.isArray(assignments.value) && !assignments.nextLink);
  let ownerAccess = false;
  for (const assignment of assignments.value) {
    const grant = assignment.properties;
    check(typeof grant.principalId === 'string' && /^\/subscriptions\/[a-f0-9-]+\/providers\/Microsoft.Authorization\/roleDefinitions\/[a-f0-9-]+$/i.test(grant.roleDefinitionId));
    const role = await read('https://management.azure.com' + grant.roleDefinitionId + '?api-version=2022-04-01', token);
    check(role.id.toLowerCase() === grant.roleDefinitionId.toLowerCase() && Array.isArray(role.properties.permissions));
    check(role.properties.permissions.every((p: { dataActions?: unknown }) => Array.isArray(p.dataActions) && p.dataActions.every(a => typeof a === 'string')));
    const affects = role.properties.permissions.some((block: {dataActions?:string[]}) =>
      Array.isArray(block.dataActions) && block.dataActions.some(action => action === '*' || action.toLowerCase().startsWith('microsoft.' + service + '/')));
    // A privileged app or group could otherwise change access before reading the journal.
    if (grant.principalId.toLowerCase() !== ownerId.toLowerCase() && grant.principalType !== 'User') {
      check(role.properties.permissions.every((p: {actions?:string[]}) => Array.isArray(p.actions) && p.actions.every(action => {
        const name = action.toLowerCase();
        if (name.endsWith('/read')) return true;
        return !name.startsWith('*') && !name.startsWith('microsoft.authorization/') && !name.startsWith('microsoft.' + service + '/') &&
          !name.startsWith('microsoft.resources/') && !name.startsWith('microsoft.managedidentity/');
      })));
    }
    if (!affects) continue;
    check(grant.principalId.toLowerCase() === ownerId.toLowerCase());
    ownerAccess = true;
  }
  check(ownerAccess);
}

export async function inspectAzureOwnerVault(vault: Extract<OwnerVault,{provider:'azure'}>, owner: OwnerAuthority, marker: string, requireRecord: boolean) {
  const credential = owner.azureCredential!;
  const arm = 'https://management.azure.com';
  const token = (await credential.getToken(arm + '/.default')).token;
  const base = '/subscriptions/' + vault.subscription + '/resourceGroups/' + vault.resourceGroup + '/providers/';
  const storage = base + 'Microsoft.Storage/storageAccounts/' + vault.storageAccount;
  const container = storage + '/blobServices/default/containers/' + vault.container;
  const vaultId = base + 'Microsoft.KeyVault/vaults/' + vault.vault;
  const [account, blob, target, keys] = await Promise.all([
    read(arm + storage + '?api-version=2023-05-01', token), read(arm + storage + '/blobServices/default?api-version=2023-05-01', token),
    read(arm + container + '?api-version=2023-05-01', token), read(arm + vaultId + '?api-version=2023-07-01', token),
  ]);
  check(account.id.toLowerCase() === storage.toLowerCase() && account.properties.allowSharedKeyAccess === false && account.properties.allowBlobPublicAccess === false
    && account.properties.supportsHttpsTrafficOnly === true && account.properties.creationTime && marked(account.tags, marker) && blob.properties.isVersioningEnabled === true
    && target.id.toLowerCase() === container.toLowerCase() && target.properties.publicAccess === 'None');
  check(keys.id.toLowerCase() === vaultId.toLowerCase() && keys.properties.tenantId === vault.tenant && keys.properties.enablePurgeProtection === true
    && marked(keys.tags, marker) && keys.properties.vaultUri === 'https://' + vault.vault + '.vault.azure.net/');
  const key = await read('https://' + vault.vault + '.vault.azure.net/keys/' + vault.key + '?api-version=7.4', (await credential.getToken('https://vault.azure.net/.default')).token);
  check(key.attributes.enabled && key.key.kty === 'RSA' && String(key.key.kid).startsWith('https://' + vault.vault + '.vault.azure.net/keys/' + vault.key + '/'));
  await azureOwnerAccess(container, token, 'storage', owner.principalId);
  check(keys.properties.enableRbacAuthorization === true);
  await azureOwnerAccess(vaultId + '/keys/' + vault.key, token, 'keyvault', owner.principalId);
  if (requireRecord) {
    const record = await new BlobServiceClient('https://' + vault.storageAccount + '.blob.core.windows.net', credential).getContainerClient(vault.container).getBlobClient('hypervibe/owner.tfstate').getProperties();
    check(record.versionId && record.etag);
  }
  return digest(vault.subscription, storage, account.properties.creationTime, container, vaultId, key.key.kid, owner.principalId);
}
