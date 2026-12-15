import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyPublishedGcpWorkflows } from '../gcp-ci-published-workflows.js';
import { buildCiReleaseConfiguration, ciTrustCondition, scopedCiId } from '../../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { grantCiReleaseAccess, renderReleaseWorkflow } from '../infrastructure-engine-ci.js';
import { getGcpProjectSetupContribution, runGcpProjectSetup } from '../../domain/services/gcp-project-setup.service.js';

vi.mock('../../domain/services/gcp-project-setup.service.js', () => ({
  getGcpProjectSetupContribution: vi.fn(), runGcpProjectSetup: vi.fn(async () => ({ success: true, mode: 'preview' })),
}));

const project = 'example-project';
const number = '123456789';
const pool = 'projects/' + number + '/locations/global/workloadIdentityPools/hypervibe-github';
const provider = pool + '/providers/github';
const memberBase = 'principalSet://iam.googleapis.com/' + pool;
const releaseIdentity = 'hypervibe-release@' + project + '.iam.gserviceaccount.com';
const runtime = 'runtime@' + project + '.iam.gserviceaccount.com';
const account = 'projects/' + project + '/serviceAccounts/' + releaseIdentity;
const runtimeAccount = 'projects/' + project + '/serviceAccounts/' + runtime;
const repository = 'owner/app';
const releases = [{ environmentName: 'original', branch: 'main', autoDeploy: true }, { environmentName: 'staging', branch: 'main', autoDeploy: true }];
const request = { projectId: 'local-project', gcpProjectId: project, adminToken: 'synthetic', repository, repositoryId: '1234',
  runtimeServiceAccountEmail: runtime, releases, verifyLegacyWorkflows: async () => 'verified-published-workflows', recordedIdentities: [{ repository, provider, releaseIdentity }] };
const address = { pool: 'google_iam_workload_identity_pool.ci_github', provider: 'google_iam_workload_identity_pool_provider.ci_github',
  account: 'google_service_account.ci_release', grant: 'google_service_account_iam_member.ci_github' };
// Google IAM v1 pool/provider, IAM policy v3, Service Usage v1. The original mapping/condition
// is the keyless workflow shipped before the move to OpenTofu (f1dcdec9^).
const mapping = { 'google.subject': 'assertion.sub', 'attribute.repository': 'assertion.repository', 'attribute.ref': 'assertion.ref' };
function google(override: Record<string, unknown> = {}) {
  const poolRecord = { name: pool, displayName: 'Hypervibe GitHub Actions', description: 'Keyless CI releases managed by Hypervibe', state: 'ACTIVE' };
  const providerRecord = { name: provider, state: 'ACTIVE', displayName: 'GitHub Actions', oidc: { issuerUri: 'https://token.actions.githubusercontent.com' },
    attributeCondition: "assertion.repository == 'owner/app'", attributeMapping: mapping };
  const native: Record<string, unknown> = {
    ['/v3/projects/' + project]: { name: 'projects/' + number, projectId: project, state: 'ACTIVE' },
    ['/v1/' + pool]: poolRecord, ['/v1/' + provider]: providerRecord,
    ['/v1/' + pool + '/providers']: { workloadIdentityPoolProviders: [providerRecord] },
    ['/v1/' + account]: { name: account, projectId: project, email: releaseIdentity, uniqueId: '234', displayName: 'Hypervibe CI releases (image updates only)' },
    ['/v1/' + runtimeAccount]: { name: runtimeAccount, projectId: project, email: runtime, uniqueId: '345' },
    ['/v1/projects/' + project + '/serviceAccounts/234:getIamPolicy']: { etag: 'release-iam', bindings: [
      { role: 'roles/iam.workloadIdentityUser', members: [memberBase + '/attribute.repository/owner/app'] }] },
    ['/v1/projects/' + project + '/serviceAccounts/345:getIamPolicy']: { etag: 'runtime-iam', bindings: [
      { role: 'roles/iam.serviceAccountUser', members: ['serviceAccount:' + releaseIdentity] }] },
    ['/v1/projects/' + project + ':getIamPolicy']: { etag: 'project-iam', bindings: [
      { role: 'roles/run.developer', members: ['serviceAccount:' + releaseIdentity] }] },
    ['/v1/' + account + '/keys']: {},
    ...Object.fromEntries(['iam', 'iamcredentials', 'sts'].map(api => {
      const name = 'projects/' + number + '/services/' + api + '.googleapis.com';
      return ['/v1/' + name, { name, state: 'ENABLED' }];
    })),
    ...override,
  };
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const path = decodeURIComponent(url.pathname);
    calls.push((init?.method ?? 'GET') + ' ' + path);
    if (init?.method === 'POST') {
      if (!path.endsWith(':getIamPolicy')) throw new Error('Unexpected write');
      const requestedVersion = path.includes('/serviceAccounts/')
        ? url.searchParams.get('options.requestedPolicyVersion')
        : JSON.parse(String(init.body)).options.requestedPolicyVersion;
      if (String(requestedVersion) !== '3') throw new Error('Expected IAM policy version 3');
    }
    if (init?.method && !['GET', 'POST'].includes(init.method)) throw new Error('Unexpected change');
    if (path.endsWith('/keys') && url.searchParams.get('keyTypes') !== 'USER_MANAGED') throw new Error('Expected user-managed keys only');
    const value = native[path];
    return value instanceof Response ? value : Response.json(value ?? {}, { status: value ? 200 : 404 });
  });
  return calls;
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('review GitHub release access when the Google project already hosts this app', () => {
  it('does not enable the preview workflow while the old project account trusts the whole repository', async () => {
    google();
    const scoped = { environmentId: 'preview-id', region: 'us-central1' };
    await expect(grantCiReleaseAccess({ ...request, scoped, releases: [releases[1]!] })).rejects.toThrow(/existing Google deploy account/);
    expect(runGcpProjectSetup).not.toHaveBeenCalled();
  });

  it('reviews independent preview access once the live account trusts only the live workflow', async () => {
    google({ ['/v1/' + provider]: { name: provider, state: 'ACTIVE',
      attributeMapping: { 'google.subject': 'assertion.sub', 'attribute.repository_id': 'assertion.repository_id' },
      attributeCondition: ciTrustCondition({ ...request, releases: [releases[0]!] }),
    } });
    const scoped = { environmentId: 'preview-id', region: 'us-central1' };
    expect(await grantCiReleaseAccess({ ...request, scoped, releases: [releases[1]!] })).toMatchObject({
      provider: expect.stringContaining('/' + scopedCiId(scoped.environmentId) + '/providers/github'),
      imageRepository: scopedCiId(scoped.environmentId),
    });
    expect(runGcpProjectSetup).toHaveBeenCalledWith(expect.objectContaining({
      ciReleaseAccess: expect.arrayContaining([expect.stringContaining('hypervibe-release-staging.yml on main, environment staging (push or manual)')]),
    }));
  });

  it('imports the historical account, pool, provider and exact grants and reviews the new workflow trust', async () => {
    google();
    await grantCiReleaseAccess(request);
    const plan = vi.mocked(runGcpProjectSetup).mock.calls[0]![0];
    const imports = plan.contribution.configuration.imports;
    expect(imports).toMatchObject({ [address.account]: account, [address.pool]: pool.replace(number, project), [address.provider]: provider.replace(number, project) });
    expect(Object.values(imports!)).toContain(project + ' roles/run.developer serviceAccount:' + releaseIdentity);
    expect(Object.values(imports!)).toContain(runtimeAccount + ' roles/iam.serviceAccountUser serviceAccount:' + releaseIdentity);
    expect(imports![address.grant]).toBe(account + ' roles/iam.workloadIdentityUser ' + memberBase + '/attribute.repository/owner/app');
    expect(plan.allowReplaceAddresses).toEqual([address.grant]);
    expect(plan.existingResourceAddresses).toEqual(expect.arrayContaining([address.account, address.pool, address.provider]));
    expect(new Set([address.pool, address.provider, address.grant].map(key => plan.contribution.configuration.resources[key]!.actionId)).size).toBe(3);
    const condition = (plan.contribution.configuration.files['ci-release.tf.json'] as any).resource.google_iam_workload_identity_pool_provider.ci_github.attribute_condition;
    expect(condition).toContain("assertion.repository_id == '1234'");
    for (const release of releases) expect(condition).toContain('hypervibe-release-' + release.environmentName + '.yml@refs/heads/main');
  });
  it.each([
    ['different repo', { ['/v1/' + provider]: { name: provider, state: 'ACTIVE', attributeCondition: "assertion.repository == 'owner/other'", attributeMapping: mapping } }],
    ['unreviewed project owner', { ['/v1/projects/' + project + ':getIamPolicy']: { etag: 'project-iam', bindings: [
      { role: 'roles/owner', members: ['serviceAccount:' + releaseIdentity] }] } }],
    ['runtime credential creation', { ['/v1/projects/' + project + '/serviceAccounts/345:getIamPolicy']: { etag: 'iam', bindings: [
      { role: 'roles/iam.serviceAccountTokenCreator', members: ['serviceAccount:' + releaseIdentity] }] } }],
    ['additional provider', { ['/v1/' + pool + '/providers']: { workloadIdentityPoolProviders: [{ name: provider }, { name: pool + '/providers/other' }] } }],
    ['incomplete provider listing', { ['/v1/' + pool + '/providers']: { workloadIdentityPoolProviders: [{ name: provider }], nextPageToken: 'more' } }],
    ['unreadable account', { ['/v1/' + account]: new Response('', { status: 403 }) }],
    ['deleted original pool', { ['/v1/' + pool]: null }],
    ['user-managed key', { ['/v1/' + account + '/keys']: { keys: [{ name: account + '/keys/other' }] } }],
    ['foreign impersonator', { ['/v1/projects/' + project + '/serviceAccounts/234:getIamPolicy']: { etag: 'iam', bindings: [
      { role: 'roles/iam.workloadIdentityUser', members: [memberBase + '/attribute.repository/other/app'] }] } }],
  ])('blocks %s before issuing an approval', async (_name, records) => {
    google(records as Record<string, unknown>);
    await expect(grantCiReleaseAccess(request)).rejects.toThrow();
    expect(runGcpProjectSetup).not.toHaveBeenCalled();
  });
  it('blocks a historical workflow whose actual push branch or missing environment would lose access', async () => {
    google();
    const scope = { ...request.recordedIdentities[0]!, ...releases[0]! };
    const current = renderReleaseWorkflow({ ...scope, gcpProjectId: project, region: 'us-central1', services: [] });
    const github = { getRef: vi.fn(async () => ({ ref: 'refs/heads/main', object: { sha: 'a'.repeat(40), type: 'commit' } })),
      getFileContent: vi.fn(async () => current) };
    const verify = () => verifyPublishedGcpWorkflows(github, repository, 'main', [scope]);
    github.getFileContent.mockResolvedValueOnce(current.replace('branches: ["main"]', 'branches: ["prior-release"]')
      .replace('    environment: "original"\n', ''));
    await expect(grantCiReleaseAccess({ ...request, verifyLegacyWorkflows: verify })).rejects.toThrow(/prior-release.*no GitHub environment/);
    expect(runGcpProjectSetup).not.toHaveBeenCalled();
    await grantCiReleaseAccess({ ...request, verifyLegacyWorkflows: verify });
    expect(runGcpProjectSetup).toHaveBeenCalledOnce();
    expect(github.getFileContent).toHaveBeenCalledWith('owner', 'app', '.github/workflows/hypervibe-release-original.yml', 'a'.repeat(40));
  });
  it('can retry a failed reduction of native-managed trust but never imports or retargets an unrecognized source scope', async () => {
    const previous = buildCiReleaseConfiguration({ ...request, projectId: project, projectNumber: number, releases });
    vi.mocked(getGcpProjectSetupContribution).mockImplementation((_p, _g, id) => id === 'ci-release' ? previous : undefined);
    try {
      const old = (previous.files['ci-release.tf.json'] as any).resource.google_iam_workload_identity_pool_provider.ci_github;
      const native = { name: provider, displayName: 'GitHub Actions', state: 'ACTIVE', oidc: { issuerUri: 'https://token.actions.githubusercontent.com' },
        attributeMapping: old.attribute_mapping, attributeCondition: old.attribute_condition };
      google({ ['/v1/' + provider]: native });
      await grantCiReleaseAccess({ ...request, releases: [releases[0]!] });
      const plan = vi.mocked(runGcpProjectSetup).mock.calls[0]![0];
      expect(plan.existingResourceAddresses).toContain(address.provider);
      expect(plan.allowImportAddresses).not.toContain(address.provider);
      google({ ['/v1/' + provider]: { ...native, attributeCondition: old.attribute_condition.replace("'1234'", "'5678'") } });
      await expect(grantCiReleaseAccess({ ...request, releases: [releases[0]!] })).rejects.toThrow();
      expect(runGcpProjectSetup).toHaveBeenCalledOnce();
    } finally {
      vi.mocked(getGcpProjectSetupContribution).mockReset();
    }
  });
  it('requires an existing app binding as well as native matching names', async () => {
    google();
    await expect(grantCiReleaseAccess({ ...request, recordedIdentities: [] } as typeof request)).rejects.toThrow();
    expect(runGcpProjectSetup).not.toHaveBeenCalled();
  });
});
