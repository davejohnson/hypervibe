import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { ProjectStore } from '../../../../domain/spec/project-engine-state.js';
import { projectStoreRows, projectStoreTags, requireStoreEvidence } from '../../project-store-evidence.js';

type Store = Extract<ProjectStore, { provider: 'gcp' }>;
const protect = [{ prevent_destroy: true }];
const labels = { 'managed-by': 'hypervibe', purpose: 'project-engine-state' };
const kmsService = 'cloudkms.googleapis.com';
const attachment = (number: string) => encodeURIComponent('cloudresourcemanager.googleapis.com/projects/' + number);
const keyRing = (s: Store) => `projects/${s.project}/locations/${s.region}/keyRings/${s.bucket}`;
const denied = ['storage.googleapis.com/objects.create', 'storage.googleapis.com/objects.update', 'storage.googleapis.com/objects.delete',
  'storage.googleapis.com/objects.get', 'storage.googleapis.com/objects.list', 'cloudkms.googleapis.com/cryptoKeyVersions.useToEncrypt',
  'cloudkms.googleapis.com/cryptoKeyVersions.useToDecrypt'];

function configuration(
  store: Store,
  resource: Record<string, Record<string, unknown>>,
  name: string,
  flags: { billable: boolean; dataBearing: boolean } = { billable: true, dataBearing: true }
): EngineConfiguration {
  const mapping = { actionId: 'project-state:setup', kind: 'storage' as const, name, billable: flags.billable, dataBearing: flags.dataBearing, requiresConfirm: true };
  return { files: { 'project-state.tf.json': { provider: { google: [{ project: store.project, region: store.region }] }, resource } },
    resources: Object.fromEntries(Object.entries(resource).flatMap(([type, entries]) => Object.keys(entries).map(key => [type + '.' + key, mapping]))) };
}

export function googleProjectStateApiConfiguration(store: Store, service: 'cloudkms.googleapis.com' | 'iamcredentials.googleapis.com' = kmsService): EngineConfiguration {
  return configuration(store, { google_project_service: { [service === kmsService ? 'kms' : 'identity']: { project: store.project, service, disable_on_destroy: false, lifecycle: protect } } },
    'Enable ' + service + ' in ' + store.project, { billable: false, dataBearing: false });
}

export function googleProjectStoreConfiguration(store: Store, deploymentEmail: string, projectNumber: string): EngineConfiguration {
  const { bucket, project, region } = store;
  requireStoreEvidence(/^[1-9]\d*$/.test(projectNumber) && /^[a-z][a-z0-9-]*@/.test(deploymentEmail) && deploymentEmail.endsWith('@' + project + '.iam.gserviceaccount.com'));
  const member = 'serviceAccount:' + deploymentEmail;
  const bucketRef = '${google_storage_bucket.state.name}', ringRef = '${google_kms_key_ring.state.id}', tag = '${google_tags_tag_value.state.id}';
  const resource: Record<string, Record<string, unknown>> = {
    google_storage_bucket: { state: { project, location: region, name: bucket, uniform_bucket_level_access: true, public_access_prevention: 'enforced',
      versioning: [{ enabled: true }], force_destroy: false, labels, lifecycle: protect } },
    google_kms_key_ring: { state: { project, location: region, name: bucket, lifecycle: protect } },
    google_kms_crypto_key: { state: { name: 'engine', key_ring: ringRef, purpose: 'ENCRYPT_DECRYPT', rotation_period: '7776000s', labels, lifecycle: protect } },
    google_storage_bucket_iam_member: { state: { bucket: bucketRef, member, role: 'roles/storage.objectAdmin' } },
    google_kms_crypto_key_iam_member: { state: { crypto_key_id: '${google_kms_crypto_key.state.id}', member, role: 'roles/cloudkms.cryptoKeyEncrypterDecrypter' } },
    google_tags_tag_key: { state: { parent: 'projects/' + projectNumber, short_name: bucket, description: 'Hypervibe project infrastructure state', lifecycle: protect } },
    google_tags_tag_value: { state: { parent: '${google_tags_tag_key.state.id}', short_name: 'private', lifecycle: protect } },
    google_tags_location_tag_binding: {
      bucket: { parent: '//storage.googleapis.com/projects/_/buckets/' + bucketRef, location: region, tag_value: tag },
      ring: { parent: '//cloudkms.googleapis.com/' + ringRef, location: region, tag_value: tag },
    },
  };
  // Deny policies can be administered only through an organization. A project
  // without one keeps its tags, so the policy can be added if it joins one.
  if (store.denyPolicy !== 'no-organization') Object.assign(resource, {
    // An application may inherit project-wide storage.objectUser. Adding a
    // bucket allow grant alone would leave it able to replace team state.
    google_iam_deny_policy: { state: { parent: attachment(projectNumber), name: bucket, display_name: 'Protect project infrastructure state',
      rules: [{ deny_rule: [{ denied_principals: ['principalSet://goog/public:all'],
        exception_principals: ['principal://iam.googleapis.com/projects/-/serviceAccounts/' + deploymentEmail],
        denied_permissions: denied, denial_condition: [{ title: 'Project state storage and encryption key',
          expression: "resource.matchTagId('${google_tags_tag_key.state.id}', '${google_tags_tag_value.state.id}')" }] }] }],
      depends_on: ['google_tags_location_tag_binding.bucket', 'google_tags_location_tag_binding.ring'], lifecycle: protect } },
  });
  return configuration(store, resource, bucket);
}

type GoogleRead = Record<string, unknown> | 'absent' | 'unknown';
async function readGoogle(url: string, token: string, storage = false): Promise<GoogleRead> {
  try {
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15000) });
    const value: unknown = await response.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unknown';
    const body = value as Record<string, unknown>;
    if (response.ok) return body;
    const err = body.error as { code?: number; status?: string; errors?: Array<{ reason?: string }> } | undefined;
    if (response.status === 404 && err?.code === 404 && (err.status === 'NOT_FOUND' ||
      (storage && Array.isArray(err.errors) && err.errors.some((entry: { reason?: string }) => entry?.reason === 'notFound')))) return 'absent';
  } catch { /* An unreadable reply provides no evidence of absence. */ }
  return 'unknown';
}

export async function inspectGoogleStateApi(store: Store, token: string): Promise<{ projectNumber: string; kms: 'enabled' | 'disabled' }> {
  const project = await readGoogle('https://cloudresourcemanager.googleapis.com/v3/projects/' + store.project, token);
  requireStoreEvidence(typeof project === 'object' && project.projectId === store.project && project.state === 'ACTIVE');
  const projectNumber = /^projects\/([1-9]\d*)$/.exec(String(project.name))?.[1];
  requireStoreEvidence(projectNumber);
  const name = 'projects/' + projectNumber + '/services/' + kmsService;
  const service = await readGoogle('https://serviceusage.googleapis.com/v1/' + name, token);
  requireStoreEvidence(typeof service === 'object' && service.name === name && ['ENABLED', 'DISABLED'].includes(String(service.state)));
  return { projectNumber, kms: service.state === 'ENABLED' ? 'enabled' : 'disabled' };
}

/** Only a readable, active project that names no parent proves there is no organization. A folder always belongs to one. */
export async function inspectGoogleOrganization(store: Store, token: string): Promise<'present' | 'none' | 'unknown'> {
  const project = await readGoogle('https://cloudresourcemanager.googleapis.com/v3/projects/' + store.project, token);
  if (typeof project !== 'object' || project.projectId !== store.project || project.state !== 'ACTIVE' || !/^projects\/[1-9]\d*$/.test(String(project.name))) return 'unknown';
  if (!Object.hasOwn(project, 'parent')) return 'none';
  return typeof project.parent === 'string' && /^(?:organizations|folders)\/[1-9]\d*$/.test(project.parent) ? 'present' : 'unknown';
}

type GoogleName = 'absent' | 'unknown' | { name: string };

async function findGoogleResource(endpoint: string, parent: string, field: string, token: string,
  match: (row: Record<string, unknown>) => boolean, valid: (row: Record<string, unknown>) => boolean): Promise<GoogleName> {
  const seen = new Set<string>();
  let pageToken = '';
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ parent, pageSize: '300', ...(pageToken && { pageToken }) });
    const data = await readGoogle(endpoint + '?' + query, token);
    if (typeof data !== 'object' || Object.keys(data).some(key => key !== field && key !== 'nextPageToken')) return 'unknown';
    const rows = data[field] ?? [];
    if (!Array.isArray(rows)) return 'unknown';
    for (const row of rows) {
      if (!row || row.parent !== parent || !valid(row)) return 'unknown';
      if (match(row)) return { name: typeof row.name === 'string' ? row.name : '' };
    }
    if (data.nextPageToken === undefined || data.nextPageToken === '') return 'absent';
    if (typeof data.nextPageToken !== 'string' || seen.has(data.nextPageToken)) return 'unknown';
    pageToken = data.nextPageToken;
    seen.add(pageToken);
  }
  return 'unknown';
}

function grantAbsent(policy: GoogleRead, role: string, member: string) {
  if (typeof policy !== 'object' || typeof policy.etag !== 'string' || !policy.etag.length) return false;
  return (policy.bindings === undefined || Array.isArray(policy.bindings) && policy.bindings.every(binding =>
    typeof binding?.role === 'string' && Array.isArray(binding.members) && binding.members.every((m: unknown) => typeof m === 'string') &&
    (binding.role !== role || !binding.members.includes(member))));
}

export async function inspectGoogleStateNames(store: Store, token: string, number: string, creates: string[] = [
  'google_storage_bucket.state', 'google_kms_key_ring.state', 'google_tags_tag_key.state', 'google_iam_deny_policy.state',
], deploymentEmail?: string): Promise<'absent' | 'present' | 'unknown'> {
  const missing = new Set(creates);
  const bucket = 'https://storage.googleapis.com/storage/v1/b/' + store.bucket;
  const ring = 'https://cloudkms.googleapis.com/v1/' + keyRing(store), key = ring + '/cryptoKeys/engine';
  const resourceManager = 'https://cloudresourcemanager.googleapis.com/v3/';
  const bucketMissing = missing.delete('google_storage_bucket.state'), ringMissing = missing.delete('google_kms_key_ring.state');
  const keyMissing = missing.delete('google_kms_crypto_key.state');
  const tagMissing = missing.delete('google_tags_tag_key.state'), valueMissing = missing.delete('google_tags_tag_value.state');
  const bucketTag = missing.delete('google_tags_location_tag_binding.bucket'), ringTag = missing.delete('google_tags_location_tag_binding.ring');
  const reads: Array<Promise<GoogleRead>> = [];
  if (bucketMissing) reads.push(readGoogle(bucket, token, true));
  if (ringMissing) reads.push(readGoogle(ring, token));
  if (keyMissing && !ringMissing) reads.push(readGoogle(key, token));
  if (missing.delete('google_iam_deny_policy.state')) reads.push(readGoogle('https://iam.googleapis.com/v2/policies/' + attachment(number) + '/denypolicies/' + store.bucket, token));
  const needsTag = tagMissing || valueMissing || bucketTag && !bucketMissing || ringTag && !ringMissing;
  if (needsTag) {
    const tag = await findGoogleResource(resourceManager + 'tagKeys', 'projects/' + number, 'tagKeys', token,
      item => item.shortName === store.bucket, item => typeof item.shortName === 'string');
    if (tagMissing) reads.push(Promise.resolve(tag));
    else {
      if (typeof tag !== 'object' || !/^tagKeys\/\d+$/.test(tag.name)) return 'unknown';
      const value = await findGoogleResource(resourceManager + 'tagValues', tag.name, 'tagValues', token,
        item => item.shortName === 'private', item => typeof item.shortName === 'string');
      if (valueMissing) reads.push(Promise.resolve(value));
      else if (typeof value !== 'object' || !/^tagValues\/\d+$/.test(value.name)) return 'unknown';
      // A binding requires a live tag value and live target. If either is
      // confirmed absent it cannot already have the proposed binding.
      if (!valueMissing && typeof value === 'object') {
        for (const target of [
          ...(bucketTag && !bucketMissing ? ['//storage.googleapis.com/projects/_/buckets/' + store.bucket] : []),
          ...(ringTag && !ringMissing ? ['//cloudkms.googleapis.com/' + keyRing(store)] : []),
        ]) reads.push(findGoogleResource('https://' + store.region + '-cloudresourcemanager.googleapis.com/v3/tagBindings', target, 'tagBindings', token,
          entry => entry.tagValue === value.name, entry => typeof entry.tagValue === 'string' && /^tagValues\/\d+$/.test(entry.tagValue)));
      }
    }
  }
  const native = await Promise.all(reads);
  if (native.some(result => typeof result === 'object')) return 'present';
  if (native.some(result => result !== 'absent')) return 'unknown';
  const member = 'serviceAccount:' + deploymentEmail;
  if (missing.delete('google_storage_bucket_iam_member.state') && !bucketMissing) {
    const policy = await readGoogle(bucket + '/iam?optionsRequestedPolicyVersion=3', token);
    if (!deploymentEmail || typeof policy !== 'object' || policy.resourceId !== 'projects/_/buckets/' + store.bucket ||
      !grantAbsent(policy, 'roles/storage.objectAdmin', member)) return 'unknown';
  }
  if (missing.delete('google_kms_crypto_key_iam_member.state') && !keyMissing && !ringMissing &&
    (!deploymentEmail || !grantAbsent(await readGoogle(key + ':getIamPolicy?options.requestedPolicyVersion=3', token), 'roles/cloudkms.cryptoKeyEncrypterDecrypter', member))) return 'unknown';
  return missing.size ? 'unknown' : 'absent';
}

export function googleProjectStoreFromState(store: Store, raw: unknown, email: string, number: string): Store {
  const row = projectStoreRows(raw, 'google', googleProjectStoreConfiguration(store, email, number));
  const bucket = row('google_storage_bucket.state'), ring = row('google_kms_key_ring.state'), key = row('google_kms_crypto_key.state');
  const bucketGrant = row('google_storage_bucket_iam_member.state'), keyGrant = row('google_kms_crypto_key_iam_member.state');
  const tag = row('google_tags_tag_key.state'), tagValue = row('google_tags_tag_value.state');
  const bucketTag = row('google_tags_location_tag_binding.bucket'), ringTag = row('google_tags_location_tag_binding.ring');
  const member = 'serviceAccount:' + email, ringId = keyRing(store);
  requireStoreEvidence(projectStoreTags(bucket.labels) && projectStoreTags(key.labels) && bucket.id === store.bucket && bucket.name === store.bucket && bucket.project === store.project && String(bucket.project_number) === number &&
    String(bucket.location).toLowerCase() === store.region && bucket.force_destroy === false && bucket.public_access_prevention === 'enforced' &&
    bucket.uniform_bucket_level_access === true && Array.isArray(bucket.versioning) && bucket.versioning[0]?.enabled === true &&
    ring.id === ringId && key.id === ringId + '/cryptoKeys/engine' && key.key_ring === ringId && key.purpose === 'ENCRYPT_DECRYPT' &&
    bucketGrant.member === member && [store.bucket, 'b/' + store.bucket].includes(String(bucketGrant.bucket)) && bucketGrant.role === 'roles/storage.objectAdmin' &&
    keyGrant.member === member && keyGrant.crypto_key_id === key.id && keyGrant.role === 'roles/cloudkms.cryptoKeyEncrypterDecrypter');
  // Google records the key ring's tag binding under the project number, whichever form was sent.
  requireStoreEvidence(tag.parent === 'projects/' + number && tag.short_name === store.bucket && /^tagKeys\/\d+$/.test(String(tag.id)) &&
    tagValue.short_name === 'private' && tagValue.parent === tag.id && /^tagValues\/\d+$/.test(String(tagValue.id)) &&
    bucketTag.parent === '//storage.googleapis.com/projects/_/buckets/' + store.bucket && ['//cloudkms.googleapis.com/' + ringId, '//cloudkms.googleapis.com/' + ringId.replace('projects/' + store.project + '/', 'projects/' + number + '/')].includes(String(ringTag.parent)) &&
    [bucketTag, ringTag].every(binding => binding.tag_value === tagValue.id && binding.location === store.region));
  // The reviewed graph for a project without an organization has no policy row, and any extra row is rejected above.
  if (store.denyPolicy === 'no-organization') return store;
  const policy = row('google_iam_deny_policy.state');
  requireStoreEvidence(policy.name === store.bucket && policy.parent === attachment(number));
  const rules = Array.isArray(policy.rules) && policy.rules.length === 1 ? policy.rules[0]?.deny_rule : undefined;
  const rule = Array.isArray(rules) && rules.length === 1 ? rules[0] : undefined;
  requireStoreEvidence(rule && JSON.stringify(rule.denied_principals) === '["principalSet://goog/public:all"]' &&
    JSON.stringify(rule.exception_principals) === JSON.stringify(['principal://iam.googleapis.com/projects/-/serviceAccounts/' + email]) &&
    Array.isArray(rule.denied_permissions) && [...rule.denied_permissions].sort().join() === [...denied].sort().join() &&
    rule.denial_condition?.[0]?.expression === "resource.matchTagId('" + tag.id + "', '" + tagValue.id + "')");
  return store;
}
