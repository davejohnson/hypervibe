import { afterEach, expect, it, vi } from 'vitest';
import { googleProjectStoreConfiguration, googleProjectStoreFromState, inspectGoogleOrganization } from '../gcp/tofu/gcp-project-state.js';
import { projectStoreSchema } from '../../../domain/spec/project-engine-state.js';

const bucket = 'hv-state-' + 'a'.repeat(24);
const google = { provider: 'gcp' as const, project: 'fixture-project', region: 'us-central1', bucket };
const alone = { ...google, denyPolicy: 'no-organization' as const };
const email = 'deploy@fixture-project.iam.gserviceaccount.com', number = '1234567890';
const deny = 'google_iam_deny_policy.state';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('treats only a readable project without a parent as having no Google organization', async () => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  const base = { projectId: google.project, name: 'projects/' + number, state: 'ACTIVE' };
  const probe = (body: object, status = 200) => {
    request.mockResolvedValueOnce(Response.json(body, { status }));
    return inspectGoogleOrganization(google, 'fixture-token');
  };
  expect(await probe(base)).toBe('none');
  expect(new URL(String(request.mock.calls[0]![0])).pathname).toBe('/v3/projects/' + google.project);
  expect(await probe({ ...base, parent: 'organizations/123' })).toBe('present');
  expect(await probe({ ...base, parent: 'folders/456' })).toBe('present');
  expect(await probe({ ...base, parent: null })).toBe('unknown');
  expect(await probe({ ...base, parent: '' })).toBe('unknown');
  expect(await probe({ ...base, projectId: 'another-project' })).toBe('unknown');
  expect(await probe({ ...base, state: 'DELETE_REQUESTED' })).toBe('unknown');
  expect(await probe({ error: { code: 403, status: 'PERMISSION_DENIED' } }, 403)).toBe('unknown');
  expect(await probe({ error: { code: 404, status: 'NOT_FOUND' } }, 404)).toBe('unknown');
  request.mockRejectedValueOnce(new Error('offline'));
  expect(await inspectGoogleOrganization(google, 'fixture-token')).toBe('unknown');
});

/** The state the live run left behind: everything except the deny policy. */
function savedState(store: typeof google, omit: string[] = []) {
  const ring = `projects/${store.project}/locations/${store.region}/keyRings/${bucket}`, member = 'serviceAccount:' + email;
  const labels = { 'managed-by': 'hypervibe', purpose: 'project-engine-state' };
  const values: Record<string, Record<string, unknown>> = {
    'google_storage_bucket.state': { id: bucket, name: bucket, project: store.project, project_number: Number(number), location: 'US-CENTRAL1', force_destroy: false,
      public_access_prevention: 'enforced', uniform_bucket_level_access: true, versioning: [{ enabled: true }], labels },
    'google_kms_key_ring.state': { id: ring },
    'google_kms_crypto_key.state': { id: ring + '/cryptoKeys/engine', key_ring: ring, purpose: 'ENCRYPT_DECRYPT', labels },
    'google_storage_bucket_iam_member.state': { bucket: 'b/' + bucket, member, role: 'roles/storage.objectAdmin' },
    'google_kms_crypto_key_iam_member.state': { crypto_key_id: ring + '/cryptoKeys/engine', member, role: 'roles/cloudkms.cryptoKeyEncrypterDecrypter' },
    'google_tags_tag_key.state': { id: 'tagKeys/123', parent: 'projects/' + number, short_name: bucket },
    'google_tags_tag_value.state': { id: 'tagValues/456', parent: 'tagKeys/123', short_name: 'private' },
    'google_tags_location_tag_binding.bucket': { parent: '//storage.googleapis.com/projects/_/buckets/' + bucket, tag_value: 'tagValues/456', location: store.region },
    'google_tags_location_tag_binding.ring': { parent: '//cloudkms.googleapis.com/' + ring, tag_value: 'tagValues/456', location: store.region },
  };
  return { values: { root_module: { resources: Object.entries(values).filter(([address]) => !omit.includes(address)).map(([address, row]) => ({
    address, type: address.split('.')[0]!, mode: 'managed', provider_name: 'registry.opentofu.org/hashicorp/google', values: row })) } } };
}

it('builds the store without the deny policy only when the store records that the project has no organization', () => {
  const usual = Object.keys(googleProjectStoreConfiguration(google, email, number).resources);
  const reduced = Object.keys(googleProjectStoreConfiguration(alone, email, number).resources);
  expect(usual).toContain(deny);
  expect(reduced).toEqual(usual.filter(address => address !== deny));
  expect(reduced).toEqual(expect.arrayContaining(['google_tags_tag_key.state', 'google_tags_tag_value.state',
    'google_tags_location_tag_binding.bucket', 'google_tags_location_tag_binding.ring']));
  expect(JSON.stringify(googleProjectStoreConfiguration(alone, email, number).files)).not.toContain('google_iam_deny_policy');
});

it('verifies the partly created store for a project without an organization and still requires the policy elsewhere', () => {
  expect(googleProjectStoreFromState(alone, savedState(alone), email, number)).toEqual(alone);
  expect(projectStoreSchema.parse(googleProjectStoreFromState(alone, savedState(alone), email, number))).toEqual(alone);
  expect(() => googleProjectStoreFromState(google, savedState(google), email, number)).toThrow(/verified/);
  expect(() => googleProjectStoreFromState(alone, savedState(alone, ['google_tags_location_tag_binding.ring']), email, number)).toThrow(/verified/);
  expect(projectStoreSchema.safeParse({ ...google, denyPolicy: 'absent' }).success).toBe(false);
  expect(projectStoreSchema.parse(google)).toEqual(google);
});

it('accepts the key ring tag as Google records it, under the project number, and refuses another project', () => {
  const recorded = (projectNumber: string) => {
    const state = savedState(alone);
    const row = state.values.root_module.resources.find(resource => resource.address === 'google_tags_location_tag_binding.ring')!;
    row.values.parent = `//cloudkms.googleapis.com/projects/${projectNumber}/locations/${alone.region}/keyRings/${bucket}`;
    return state;
  };
  expect(googleProjectStoreFromState(alone, recorded(number), email, number)).toEqual(alone);
  expect(() => googleProjectStoreFromState(alone, recorded('999999'), email, number)).toThrow(/verified/);
});
