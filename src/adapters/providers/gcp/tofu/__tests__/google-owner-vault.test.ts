import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGoogleOwnerVault, googleVaultProjectNumber, locateGoogleOwnerVault } from '../gcp-owner-vault.js';

const setup = { project: 'demo-project', number: '12345', region: 'us-central1', marker: '1234abcd',
  bucket: 'hv-owner-12345-1234abcd', ring: 'hv-owner-1234abcd', ownerEmail: 'owner@example.org' };
afterEach(() => vi.unstubAllGlobals());
describe('private Google owner storage', () => {
  it('limits the deny to the regional vault bucket and its dedicated key ring and grants the verified human data access', () => {
    const graph = buildGoogleOwnerVault(setup);
    const resource = (graph.files['owner-vault.tf.json'] as { resource: Record<string, Record<string, Record<string, unknown>>> }).resource;
    expect(resource.google_storage_bucket!.owner).toMatchObject({ uniform_bucket_level_access: true, public_access_prevention: 'enforced', versioning: [{ enabled: true }] });
    expect(resource.google_iam_deny_policy!.owner).toMatchObject({ parent: 'cloudresourcemanager.googleapis.com%2Fprojects%2F12345',
      rules: [{ deny_rule: [{ exception_principals: ['principal://goog/subject/owner@example.org'], denied_principals: ['principalSet://goog/public:all'],
        denial_condition: [{ expression: "resource.matchTagId('${google_tags_tag_key.owner.id}', '${google_tags_tag_value.owner.id}')" }] }] }] });
    expect(Object.keys(resource.google_tags_location_tag_binding!)).toEqual(['bucket', 'ring']);
    expect(resource.google_storage_bucket_iam_member!.owner?.member).toBe('user:' + setup.ownerEmail);
    expect(resource.google_kms_crypto_key_iam_member!.owner?.member).toBe('user:' + setup.ownerEmail);
    expect(Object.values(graph.resources).every(r => r.dataBearing && r.billable && r.requiresConfirm)).toBe(true);
  });
  it.each(['absent','denied','ambiguous404','partial','tag collision','existing'] as const)('treats %s native evidence conservatively', async mode => {
    const ring = 'projects/demo-project/locations/us-central1/keyRings/hv-owner-1234abcd';
    const key = ring + '/cryptoKeys/journal';
    const wire = vi.fn(async (url: string) => {
      if (url.includes('/v3/projects/')) return Response.json({ projectId: setup.project, state: 'ACTIVE', name: 'projects/' + setup.number });
      if (url.includes('/tagKeys?')) return Response.json({ tagKeys: mode === 'tag collision' ? [{ parent: 'projects/12345', shortName: 'hv-vault-1234abcd' }] : [] });
      if (mode === 'denied' && url.includes('/denypolicies/')) return Response.json({ error: { code: 403 } }, { status: 403 });
      if (mode === 'ambiguous404') return Response.json({}, { status: 404 });
      if ((mode === 'existing' || mode === 'partial') && url.includes('storage.googleapis.com/')) return Response.json({ projectNumber: setup.number, id: setup.bucket, name: setup.bucket });
      if (mode === 'existing' && url.includes('cloudkms.googleapis.com')) return Response.json({ name: url.includes('/cryptoKeys/') ? key : ring });
      return Response.json({ error: { code: 404, status: 'NOT_FOUND' } }, { status: 404 });
    });
    vi.stubGlobal('fetch', wire);
    await expect(googleVaultProjectNumber(setup.project, 'token')).resolves.toBe('12345');
    await expect(locateGoogleOwnerVault(setup, 'token')).resolves.toEqual(mode === 'absent' ? 'absent' : mode === 'existing' ? {
      provider: 'gcp', project: setup.project, bucket: setup.bucket, key } : 'unknown');
  });
});
