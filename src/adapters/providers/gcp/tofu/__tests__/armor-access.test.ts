import { afterEach, expect, it, vi } from 'vitest';
import { GcpBootstrapClient, type GcpIamBinding } from '../../gcp-bootstrap.client.js';
import { armorAccess, armorWindow, previousArmorExpiry, verifyArmorScope } from '../armor-access.js';

afterEach(() => { vi.useRealTimers(); });

function fixture() {
  vi.useFakeTimers({ now: Date.parse('2027-01-01T00:00:00Z') });
  const project = 'example-project';
  const deploy = 'hypervibe-deploy@example-project.iam.gserviceaccount.com';
  const until = '2027-01-01T01:00:00.000Z';
  const expired = '2026-12-31T23:00:00.000Z';
  const role = 'projects/example-project/roles/hypervibeArmorPreview';
  const permissions = ['compute.securityPolicies.create', 'compute.securityPolicies.delete', 'compute.securityPolicies.update'];
  const grant = (at: string) => ({ role, members: ['serviceAccount:' + deploy], condition: {
    title: 'hypervibe-armor-preview', expression: 'request.time < timestamp("' + at + '")',
  } });
  const bindings: GcpIamBinding[] = [];
  const client = new GcpBootstrapClient({ accessToken: 'fixture', fetch: vi.fn(), sleep: vi.fn() });
  const account = { email: deploy, projectId: project, uniqueId: '123', name: 'projects/example-project/serviceAccounts/' + deploy };
  vi.spyOn(client, 'getServiceAccount').mockResolvedValue(account);
  const read = vi.spyOn(client, 'getProjectRole').mockResolvedValue(null);
  vi.spyOn(client, 'getProjectIamPolicy').mockResolvedValue({ version: 3, etag: 'etag', bindings });
  const current = { name: role, stage: 'BETA', includedPermissions: [...permissions].reverse() };
  const verify = (applied = false, previous?: string) => verifyArmorScope(client, project, '123', until, previous, applied);
  return { project, account, until, expired, grant, permissions, read, bindings, current, verify };
}

it('looks up the project role and treats only a Google 404 as absence', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{}', { status: 403 }))
    .mockResolvedValueOnce(new Response('{}', { status: 404 }));
  const client = new GcpBootstrapClient({ accessToken: 'fixture', fetch: request, sleep: vi.fn() });
  await expect(client.getProjectRole('example-project', '../another')).rejects.toThrow();
  await expect(client.getProjectRole('example-project', 'hypervibeArmorPreview')).rejects.toMatchObject({ status: 403 });
  expect(await client.getProjectRole('example-project', 'hypervibeArmorPreview')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith('https://iam.googleapis.com/v1/projects/example-project/roles/hypervibeArmorPreview',
    expect.objectContaining({ method: 'GET' }));
});

it('generates just the three policy permissions and a conditional project grant for the deployment identity', () => {
  const { project, until, permissions, grant } = fixture();
  const { configuration } = armorAccess(project, until);
  const { role, members, condition } = grant(until);
  expect(configuration.files).toEqual({ 'project-setup.tf.json': { resource: {
    google_project_iam_custom_role: { armor_preview: { project, role_id: 'hypervibeArmorPreview', stage: 'BETA', title: expect.any(String), permissions } },
    google_project_iam_member: { armor_preview: { project, member: members[0], role,
      condition: [condition], depends_on: ['google_project_iam_custom_role.armor_preview'] } },
  } } });
  expect(previousArmorExpiry(project, configuration)).toBe(until);
  expect(() => previousArmorExpiry('different-project', configuration)).toThrow();
  expect(() => armorAccess(project, until + ' || true')).toThrow();
});

it('refuses a collision, changed account, different grant, missing result or extra permission', async () => {
  const { verify, read, current, bindings, grant, until, account } = fixture();
  await verify();
  await expect(verify(true)).rejects.toThrow();
  read.mockResolvedValue(current);
  await expect(verify()).rejects.toThrow();
  bindings.push(grant(until));
  await verify(true);
  bindings.push({ role: current.name, members: ['allUsers'] });
  await expect(verify(true)).rejects.toThrow();
  bindings.pop();
  bindings[0].condition = undefined;
  await expect(verify(true)).rejects.toThrow();
  bindings[0] = grant(until);
  current.includedPermissions.push('compute.firewalls.delete');
  await expect(verify(true)).rejects.toThrow();
  current.includedPermissions.pop();
  account.uniqueId = '456';
  await expect(verify(true)).rejects.toThrow();
});

it('permits renewal only for the exact expired grant and stops at the original deadline', async () => {
  const { verify, read, current, bindings, grant, until, expired } = fixture();
  read.mockResolvedValue(current);
  bindings.push(grant(expired));
  await verify(false, expired);
  await expect(verify(true, expired)).rejects.toThrow();
  bindings[0] = grant(until);
  await expect(verify(false, until)).rejects.toThrow();
  await verify(true, expired);
  vi.advanceTimersByTime(armorWindow);
  await expect(verify(true, expired)).rejects.toThrow();
  await expect(verify(false, expired)).rejects.toThrow();
});
