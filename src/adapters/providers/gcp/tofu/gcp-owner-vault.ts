import type { OwnerVault } from '../../../../domain/plan/owner-state.contract.js';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';

type GoogleVault = Extract<OwnerVault, { provider: 'gcp' }>;
export interface GoogleVaultSetup {
  project: string; number: string; region: string; marker: string; bucket: string; ring: string; ownerEmail: string;
}

const protect = [{ prevent_destroy: true }];
export const googleOwnerStorageDeny = ['storage.googleapis.com/objects.create', 'storage.googleapis.com/objects.update',
  'storage.googleapis.com/objects.delete', 'storage.googleapis.com/objects.get', 'storage.googleapis.com/objects.list',
  'storage.googleapis.com/buckets.update', 'storage.googleapis.com/buckets.delete', 'storage.googleapis.com/buckets.setIamPolicy',
  'storage.googleapis.com/buckets.deleteTagBinding'];
export const googleOwnerKeyDeny = ['cloudkms.googleapis.com/cryptoKeyVersions.useToEncrypt', 'cloudkms.googleapis.com/cryptoKeyVersions.useToDecrypt',
  'cloudkms.googleapis.com/cryptoKeyVersions.create', 'cloudkms.googleapis.com/cryptoKeyVersions.update', 'cloudkms.googleapis.com/cryptoKeyVersions.destroy',
  'cloudkms.googleapis.com/cryptoKeys.create', 'cloudkms.googleapis.com/cryptoKeys.update', 'cloudkms.googleapis.com/cryptoKeys.setIamPolicy',
  'cloudkms.googleapis.com/keyRings.setIamPolicy'];
const keyRing = (s: GoogleVaultSetup) => `projects/${s.project}/locations/${s.region}/keyRings/${s.ring}`;
const tagName = (s: GoogleVaultSetup) => 'hv-vault-' + s.marker;
const denyParent = (s: GoogleVaultSetup) => encodeURIComponent('cloudresourcemanager.googleapis.com/projects/' + s.number);

export function buildGoogleOwnerVault(s: GoogleVaultSetup): EngineConfiguration {
  const labels = { 'managed-by': 'hypervibe', purpose: 'owner-state', 'owner-scope': s.marker };
  const member = 'user:' + s.ownerEmail;
  const tag = '${google_tags_tag_value.owner.id}';
  const ring = '${google_kms_key_ring.owner.id}';
  const bucket = '${google_storage_bucket.owner.name}';
  const resources = {
    google_storage_bucket: { owner: { name: s.bucket, project: s.project, location: s.region, uniform_bucket_level_access: true,
      public_access_prevention: 'enforced', versioning: [{ enabled: true }], force_destroy: false, labels, lifecycle: protect } },
    google_kms_key_ring: { owner: { name: s.ring, location: s.region, project: s.project, lifecycle: protect } },
    google_kms_crypto_key: { owner: { name: 'journal', key_ring: ring, purpose: 'ENCRYPT_DECRYPT', labels, lifecycle: protect } },
    google_storage_bucket_iam_member: { owner: { bucket, role: 'roles/storage.objectAdmin', member } },
    google_kms_crypto_key_iam_member: { owner: { crypto_key_id: '${google_kms_crypto_key.owner.id}', role: 'roles/cloudkms.cryptoKeyEncrypterDecrypter', member } },
    google_tags_tag_key: { owner: { parent: 'projects/' + s.number, short_name: tagName(s), description: 'Private Hypervibe owner journal', lifecycle: protect } },
    google_tags_tag_value: { owner: { parent: '${google_tags_tag_key.owner.id}', short_name: 'private', lifecycle: protect } },
    google_tags_location_tag_binding: {
      bucket: { parent: '//storage.googleapis.com/projects/_/buckets/' + bucket, location: s.region, tag_value: tag },
      ring: { parent: '//cloudkms.googleapis.com/' + ring, location: s.region, tag_value: tag },
    },
    google_iam_deny_policy: { owner: { parent: denyParent(s), name: tagName(s), display_name: 'Protect Hypervibe owner journal',
      rules: [{ deny_rule: [{ denied_principals: ['principalSet://goog/public:all'], exception_principals: ['principal://goog/subject/' + s.ownerEmail],
        denied_permissions: [...googleOwnerStorageDeny, ...googleOwnerKeyDeny], denial_condition: [{ title: 'Only the tagged owner vault',
          expression: "resource.matchTagId('${google_tags_tag_key.owner.id}', '${google_tags_tag_value.owner.id}')" }] }] }],
      depends_on: ['google_tags_location_tag_binding.bucket', 'google_tags_location_tag_binding.ring'], lifecycle: protect } },
  };
  const action = { actionId: 'owner-state:setup-vault', kind: 'storage' as const, name: s.bucket,
    billable: true, dataBearing: true, requiresConfirm: true };
  return { files: { 'provider.tf.json': { provider: { google: [{ project: s.project, region: s.region }] } },
    'owner-vault.tf.json': { resource: resources } },
    resources: Object.fromEntries(Object.entries(resources).flatMap(([type, children]) => Object.keys(children).map(key => [type + '.' + key, action]))) };
}

async function named(url: string, token: string, storage = false): Promise<Record<string, unknown> | 'absent' | 'unknown'> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: 'Bearer ' + token } });
  const parsed: unknown = await response.json();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
  const body = parsed as Record<string, unknown> & { error?: { code?: number; status?: string; errors?: { reason?: string }[] } };
  if (response.ok) return body;
  if (response.status === 404 && body.error?.code === 404 && (body.error.status === 'NOT_FOUND'
    || storage && Array.isArray(body.error.errors) && body.error.errors.some((e: { reason?: string }) => e.reason === 'notFound'))) return 'absent';
  return 'unknown';
}

export async function googleVaultProjectNumber(project: string, token: string) {
  const data = await named('https://cloudresourcemanager.googleapis.com/v3/projects/' + project, token);
  if (typeof data === 'object' && data.projectId === project && data.state === 'ACTIVE') return /^projects\/(\d+)$/.exec(String(data.name))?.[1];
}

/** getNamespaced returns permission-denied for a missing tag. Only a complete parent listing proves absence. */
async function tagKeyAbsent(s: GoogleVaultSetup, token: string) {
  let pageToken = '';
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ parent: 'projects/' + s.number, pageSize: '300', ...(pageToken ? { pageToken } : {}) });
    const result = await named('https://cloudresourcemanager.googleapis.com/v3/tagKeys?' + params, token);
    if (typeof result !== 'object' || result.tagKeys !== undefined && !Array.isArray(result.tagKeys)) return false;
    for (const key of result.tagKeys ?? []) {
      if (key.parent !== 'projects/' + s.number || typeof key.shortName !== 'string' || key.shortName === tagName(s)) return false;
    }
    if (!result.nextPageToken) return true;
    if (typeof result.nextPageToken !== 'string' || result.nextPageToken === pageToken) return false;
    pageToken = result.nextPageToken;
  }
  return false;
}

export async function locateGoogleOwnerVault(s: GoogleVaultSetup, token: string): Promise<GoogleVault | 'absent' | 'unknown'> {
  try {
    const ring = keyRing(s);
    const vault: GoogleVault = { provider: 'gcp', project: s.project, bucket: s.bucket, key: ring + '/cryptoKeys/journal' };
    const [bucket, key, ringInfo, deny, noTag] = await Promise.all([
      named('https://storage.googleapis.com/storage/v1/b/' + s.bucket, token, true),
      named('https://cloudkms.googleapis.com/v1/' + vault.key, token), named('https://cloudkms.googleapis.com/v1/' + ring, token),
      named('https://iam.googleapis.com/v2/policies/' + denyParent(s) + '/denypolicies/' + tagName(s), token), tagKeyAbsent(s, token),
    ]);
    if ([bucket, key, ringInfo, deny].every(result => result === 'absent') && noTag) return 'absent';
    if (typeof bucket === 'object' && bucket.projectNumber === s.number && bucket.name === s.bucket && bucket.id === s.bucket
      && typeof key === 'object' && key.name === vault.key && typeof ringInfo === 'object' && ringInfo.name === ring) return vault;
    return 'unknown';
  } catch { return 'unknown'; }
}
