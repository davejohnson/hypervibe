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
  const role = 'roles/compute.securityAdmin';
  const grant = (at: string) => ({ role, members: ['serviceAccount:' + deploy], condition: {
    title: 'hypervibe-armor-preview', expression: 'request.time < timestamp("' + at + '")',
  } });
  const bindings: GcpIamBinding[] = [];
  const client = new GcpBootstrapClient({ accessToken: 'fixture', fetch: vi.fn(), sleep: vi.fn() });
  const account = { email: deploy, projectId: project, uniqueId: '123', name: 'projects/example-project/serviceAccounts/' + deploy };
  vi.spyOn(client, 'getServiceAccount').mockResolvedValue(account);
  vi.spyOn(client, 'getProjectIamPolicy').mockResolvedValue({ version: 3, etag: 'etag', bindings });
  const verify = (applied = false, previous?: string) => verifyArmorScope(client, project, '789', '123', until, previous, applied);
  return { project, account, until, expired, grant, bindings, verify };
}

it('refuses an unreadable project policy instead of assuming the role is available', async () => {
  const client = new GcpBootstrapClient({ accessToken: 'fixture', fetch: vi.fn(), sleep: vi.fn() });
  vi.spyOn(client, 'getServiceAccount').mockResolvedValue(null);
  vi.spyOn(client, 'getProjectIamPolicy').mockRejectedValue(new Error('forbidden'));
  await expect(verifyArmorScope(client, 'example-project', '789', '123', fixture().until, undefined, false)).rejects.toThrow('forbidden');
});

it('generates only an expiring standard security admin grant for the deployment identity', () => {
  const { project, until, grant } = fixture();
  const { configuration } = armorAccess(project, until);
  const { members, condition } = grant(until);
  expect(Object.keys(configuration.resources)).toEqual(['google_project_iam_member.armor_preview']);
  expect(configuration.files).toEqual({ 'project-setup.tf.json': { resource: {
    google_project_iam_member: { armor_preview: { project, member: members[0], role: 'roles/compute.securityAdmin', condition: [condition] } },
  } } });
  expect(previousArmorExpiry(project, configuration)).toBe(until);
  expect(() => previousArmorExpiry('different-project', configuration)).toThrow();
  expect(() => armorAccess(project, until + ' || true')).toThrow();
});

it('never interprets the previous custom role as approval of the broader standard role', () => {
  const { project, until, grant } = fixture();
  const { members, condition } = grant(until);
  const saved = armorAccess(project, until).configuration;
  saved.files['project-setup.tf.json'] = { resource: {
    google_project_iam_custom_role: { armor_preview: { project, role_id: 'hypervibeArmorPreview', stage: 'BETA',
      title: 'Hypervibe Cloud Armor preview', permissions: ['compute.securityPolicies.create', 'compute.securityPolicies.delete', 'compute.securityPolicies.update'] } },
    google_project_iam_member: { armor_preview: { project, role: 'projects/example-project/roles/hypervibeArmorPreview',
      member: members[0], condition: [condition], depends_on: ['google_project_iam_custom_role.armor_preview'] } },
  } };
  expect(() => previousArmorExpiry(project, saved)).toThrow();
});

it('leaves independent admins intact and rejects ambiguous, missing or broader grants', async () => {
  const { verify, bindings, grant, until, account } = fixture();
  const admin = { role: 'roles/compute.securityAdmin', members: ['user:admin@example.org'] };
  bindings.push(admin);
  await verify();
  await expect(verify(true)).rejects.toThrow();
  bindings.push(grant(until));
  await expect(verify()).rejects.toThrow();
  await verify(true);
  for (const member of ['allUsers', 'allAuthenticatedUsers', 'serviceAccount:' + account.email,
    'principalSet://cloudresourcemanager.googleapis.com/projects/789/type/ServiceAccount']) {
    bindings.push({ role: admin.role, members: [member] });
    await expect(verify(true)).rejects.toThrow();
    bindings.pop();
  }
  bindings[1].condition = undefined;
  await expect(verify(true)).rejects.toThrow();
  bindings[1] = { ...grant(until), role: 'roles/compute.admin' };
  await expect(verify(true)).rejects.toThrow();
  bindings[1] = { ...grant(until), members: admin.members };
  await expect(verify()).rejects.toThrow();
  bindings[1] = grant(until);
  bindings[1].members.push(...admin.members);
  await expect(verify(true)).rejects.toThrow();
  bindings[1] = grant(until);
  account.uniqueId = '456';
  await expect(verify(true)).rejects.toThrow();
});

it('permits renewal only for the exact expired grant and stops at the original deadline', async () => {
  const { verify, bindings, grant, until, expired } = fixture();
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
