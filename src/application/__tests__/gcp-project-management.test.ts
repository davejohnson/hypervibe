import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../infrastructure-engine.js', () => ({ resolveEngineContext: vi.fn() }));
vi.mock('../../domain/services/cloud-prepare.execute.js', () => ({ getDefaultAdminAccessToken: async () => 'fixture-token' }));
vi.mock('../../adapters/providers/gcp/gcp-project-operator.js', () => ({ readGoogleProjectOperator: async () => ({ apiEnabled: true, identities: undefined }) }));

import { resolveEngineContext } from '../infrastructure-engine.js';
import { prepareGoogleProjectState } from '../gcp-project-management.js';
import type { ProjectStateSetup } from '../project-management-state.js';

const project = 'fixture-project', number = '1234567890', deny = 'google_iam_deny_policy.state';
const email = 'deploy@' + project + '.iam.gserviceaccount.com';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function prepare(parent: 'missing' | 'unreadable' | string) {
  vi.mocked(resolveEngineContext).mockResolvedValue({ gcpProjectId: project, region: 'us-central1', runtimeServiceAccountEmail: 'run@' + project + '.iam.gserviceaccount.com',
    environment: { id: 'env', projectId: 'project', platformBindings: {} }, auth: { env: {}, redact: [] }, state: { provider: 'gcp', projectId: 'project', environmentId: 'env', partition: 'environment' },
    adapter: { engineConnection: () => ({ credentials: JSON.stringify({ client_email: email }) }) } } as never);
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    expect(url.hostname).toMatch(/^(cloudresourcemanager|serviceusage)\.googleapis\.com$/);
    if (url.hostname === 'serviceusage.googleapis.com') return Response.json({ name: 'projects/' + number + '/services/cloudkms.googleapis.com', state: 'ENABLED' });
    // The project number comes from the first read. Only the organization read may be unreadable.
    if (parent === 'unreadable' && reads++ > 0) return Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 });
    return Response.json({ projectId: project, name: 'projects/' + number, state: 'ACTIVE', ...(parent !== 'missing' && parent !== 'unreadable' && { parent }) });
  }));
  const params = { project: { id: 'project', name: 'fixture' }, environmentName: 'production', spec: { environments: { production: { hosting: {} } } } };
  return await prepareGoogleProjectState({} as never, params as never, 'example/fixture') as ProjectStateSetup;
}

it('plans the usual protected store when the project has an organization or its parent cannot be read', async () => {
  const usual = await prepare('organizations/42');
  expect(Object.keys(usual.configuration.resources)).toContain(deny);
  expect(usual.notice).toBeUndefined();
  expect(usual.setupConsequences).toBe('The deploying account receives storage object and key access. A project tag, regional bindings and an IAM deny policy protect the tagged state resources from application identities. Setup needs tag and deny policy administration.');
  const unknown = await prepare('unreadable');
  expect(unknown.configuration).toEqual(usual.configuration);
  expect(unknown.setupConsequences).toBe(usual.setupConsequences);
  expect(unknown.notice).toBeUndefined();
  expect(unknown.label).toBe(usual.label);
});

it('plans the store without the deny policy and says so plainly when the project has no organization', async () => {
  const usual = await prepare('folders/7');
  const alone = await prepare('missing');
  expect(Object.keys(alone.configuration.resources)).toEqual(Object.keys(usual.configuration.resources).filter(address => address !== deny));
  // The saved setup state is found by this label. Changing it would strand a partly created store.
  expect(alone.label).toBe(usual.label);
  for (const text of [alone.notice, alone.setupConsequences]) {
    expect(text).toContain('has no Google organization');
    expect(text).toMatch(/app’s own identities may be able to read/);
  }
  expect(alone.setupConsequences).not.toContain('deny policy protect');
  const bucket = /hv-state-[a-f0-9]{24}/.exec(alone.label)![0];
  const recorded = { provider: 'gcp' as const, project, region: 'us-central1', bucket, denyPolicy: 'no-organization' as const };
  const protectedStore = { provider: 'gcp' as const, project, region: 'us-central1', bucket };
  // A store recorded either way stays usable, so a project that later joins an organization is not blocked.
  for (const setup of [alone, usual]) {
    expect(setup.accepts(recorded)).toBe(true);
    expect(setup.accepts(protectedStore)).toBe(true);
    expect(setup.accepts({ ...protectedStore, region: 'us-east1' })).toBe(false);
  }
});
