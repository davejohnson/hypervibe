import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareGoogleOwnerVault } from '../google-owner-vault-setup.js';
import * as cloud from '../infrastructure-engine.js';
import * as authority from '../owner-vault-access.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe('Google owner-vault preparation', () => {
  const params = { project: { id: 'local-project', name: 'app', gitRemoteUrl: 'https://github.com/owner/app' }, specRevision: 1, environmentName: 'prod',
    spec: { environments: { prod: { hosting: { provider: 'cloudrun', gcpProjectId: 'demo-project', region: 'us-central1' } } } } };
  const ctx = { repos: { environments: { findByProjectAndName: () => ({ id: 'ENV', platformBindings: { projectId: 'demo-project' } }) } } };
  it('uses the separate human token for setup and never returns credentials in the resource review', async () => {
    vi.spyOn(cloud, 'engineGcpAdapter').mockResolvedValue({ engineConnection: () => ({ projectId: 'demo-project', credentials: 'synthetic-deploy-key' }) } as never);
    const owner = vi.spyOn(authority, 'resolveOwnerAuthority').mockResolvedValue({ scope: { repositoryId: '98765' }, principal: 'owner@example.org',
      principalId: '12345', googleToken: 'synthetic-human-token' } as never);
    const read = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.headers).toMatchObject({ authorization: 'Bearer synthetic-human-token' });
      return Response.json({ projectId: 'demo-project', state: 'ACTIVE', name: 'projects/123456' });
    });
    vi.stubGlobal('fetch', read);
    const prepared = await prepareGoogleOwnerVault(ctx as never, params as never, 'owner/app', 'ENV');
    if ('blocked' in prepared) throw new Error(prepared.blocked);
    expect(owner).toHaveBeenCalledWith(ctx, { repository: 'owner/app', project: 'app', target: { provider: 'gcp', project: 'demo-project', region: 'us-central1' } });
    expect(prepared.ownerId).toBe('12345');
    await expect(prepared.administrator()).resolves.toMatchObject({ env: { GOOGLE_PROJECT: 'demo-project', GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic-human-token' } });
    expect(JSON.stringify(prepared.configuration)).not.toContain('synthetic-');
  });
  it('refuses an access connection in a different project before any owner access or cloud writes', async () => {
    vi.spyOn(cloud, 'engineGcpAdapter').mockResolvedValue({ engineConnection: () => ({ projectId: 'another-project' }) } as never);
    const owner = vi.spyOn(authority, 'resolveOwnerAuthority');
    await expect(prepareGoogleOwnerVault(ctx as never, params as never, 'owner/app', 'ENV')).resolves.toMatchObject({ blocked: expect.stringContaining('verified Google Cloud project') });
    expect(owner).not.toHaveBeenCalled();
  });
});
