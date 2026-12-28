import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as setup from '../../domain/services/gcp-project-setup.service.js';
import { configurationDigest, engineStatePaths } from '../../adapters/engine/opentofu/workspace.js';
import { OPENTOFU_VERSION } from '../../adapters/engine/opentofu/versions.js';
import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';
import { setupAccess } from '../../adapters/storage/gcp-setup-report.js';
import { reviewDetail } from '../../presentation/local-review.js';
import { GCP_SECRET_SCOPE_CONTRIBUTION, gcpServiceIdentityEmail } from '../../domain/services/gcp-secret-scope.js';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import * as googleSignIn from '../../domain/services/cloud-prepare.execute.js';
import { registerConnectionsTools } from '../../tools/connections.tools.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import { buildSecretScopeConfiguration, readSecretScopeInput, type SecretScopeSetupInput } from '../../adapters/providers/gcp/tofu/secret-scope-setup.js';
import { readVerifiedSecretScope, recordVerifiedSecretScope } from '../../adapters/providers/gcp/secret-scope-state.js';
import { buildCiReleaseConfiguration, ciReleaseIdentity, ciWorkloadIdentityProvider } from '../../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { grantCiReleaseAccess, matchesAppliedCiReleaseAccess, previewCiReleaseAccess } from '../infrastructure-engine-ci.js';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';

const PROJECT_ID = 'local-project';
const GCP_PROJECT_ID = 'example-project';
const PROJECT_NUMBER = '456789';
const RUNTIME_EMAIL = `runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com`;
const DEPLOY_EMAIL = `deploy@${GCP_PROJECT_ID}.iam.gserviceaccount.com`;
const WEB_IDENTITY = `hv-staging-web-11111111@${GCP_PROJECT_ID}.iam.gserviceaccount.com`;
const WORKER_IDENTITY = `hv-staging-worker-22222222@${GCP_PROJECT_ID}.iam.gserviceaccount.com`;

const baseSecretScope: SecretScopeSetupInput = {
  gcpProjectId: GCP_PROJECT_ID,
  projectNumber: PROJECT_NUMBER,
  runtimeServiceAccountEmail: RUNTIME_EMAIL,
  deployServiceAccountEmail: DEPLOY_EMAIL,
  deploymentPolicyReader: true,
  runtimeProjectRoles: ['roles/cloudsql.client'],
  runtimeExcludedSecretIds: ['staging-api-key'],
  identities: [
    { environment: 'staging', service: 'web', accountId: 'hv-staging-web-11111111', email: WEB_IDENTITY, excludedSecretIds: [] },
    { environment: 'staging', service: 'worker', accountId: 'hv-staging-worker-22222222', email: WORKER_IDENTITY, excludedSecretIds: ['staging-api-key'] },
  ],
};

const baseAccess = {
  projectId: PROJECT_ID,
  gcpProjectId: GCP_PROJECT_ID,
  adminToken: 'synthetic-token',
  repository: 'owner/app',
  repositoryId: '1234',
  runtimeServiceAccountEmail: RUNTIME_EMAIL,
  releases: [{ environmentName: 'staging', branch: 'main', autoDeploy: true }],
};

let directory: string;
let plannedConfigurations: EngineConfiguration[];
let appliedAddresses: string[][];
let allNoop: boolean;
let omitExtraActions: boolean;

function writeManifest(contributions: Record<string, EngineConfiguration>, verifiedCiRelease?: string) {
  const paths = engineStatePaths({ provider: 'gcp', projectId: PROJECT_ID, environmentId: GCP_PROJECT_ID, partition: 'project-shared' }, directory);
  fs.mkdirSync(paths.root, { recursive: true });
  fs.writeFileSync(path.join(paths.root, 'setup-manifest.json'), JSON.stringify({
    contributions,
    ...(verifiedCiRelease ? { verifiedCiRelease } : {}),
  }), { mode: 0o600 });
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-ci-secret-scope-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  plannedConfigurations = [];
  appliedAddresses = [];
  allNoop = false;
  omitExtraActions = false;

  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) =>
    String(url).endsWith('/v3/projects/' + GCP_PROJECT_ID)
      ? Response.json({ name: `projects/${PROJECT_NUMBER}`, projectId: GCP_PROJECT_ID, state: 'ACTIVE' })
      : new Response(null, { status: 404 })));

  const realRun = setup.runGcpProjectSetup;
  vi.spyOn(setup, 'runGcpProjectSetup').mockImplementation(params => realRun({ ...params, dataDir: directory }, {
    engine: {
      async plan({ configuration, planId, state }) {
        plannedConfigurations.push(structuredClone(configuration));
        const plans = engineStatePaths(state, directory).plans;
        const binary = Buffer.from(`native-plan:${planId}`);
        fs.writeFileSync(path.join(plans, planId + '.tfplan'), binary);
        fs.writeFileSync(path.join(plans, planId + '.config.json'), JSON.stringify(configuration));
        const segment = {
          id: 'opentofu:' + planId, engine: 'opentofu' as const,
          planDigest: createHash('sha256').update(binary).digest('hex'),
          configurationDigest: configurationDigest(configuration),
          engineVersion: OPENTOFU_VERSION, providerVersions: {},
        };
        const actions: PlanAction[] = Object.entries(configuration.resources)
          .filter(([address]) => !omitExtraActions || !address.startsWith('google_service_account_iam_member.'))
          .map(([address, resource]) => {
            const identitySetup = !configuration.files['ci-release.tf.json'];
            const isCiOrActAs = address.includes('ci_') || resource.name.includes(ciReleaseIdentity(GCP_PROJECT_ID));
            return {
              id: resource.actionId,
              type: allNoop || (!identitySetup && !isCiOrActAs) ? 'noop' : 'create',
              verified: true,
              resource: { kind: resource.kind, provider: 'gcp', name: resource.name },
              reason: identitySetup ? `OpenTofu will create ${address}.` : resource.name,
              ...(identitySetup && address.includes('_iam_member.') && { diff: [{ field: address + '.access',
                from: 'resource absent', to: 'access rule added, details not reviewed' }] }),
              metadata: { engineSegment: { ...segment, addresses: [address] } },
            };
          });
        return { ok: true, segmentId: segment.id, segment, planFile: planId + '.tfplan', blockers: [], unmanagedDeletes: [], actions };
      },
      async apply({ approvedAddresses }) {
        appliedAddresses.push([...approvedAddresses]);
        return { outcomes: Object.fromEntries(approvedAddresses.map(address => [address, 'succeeded' as const])), diagnostics: [] };
      },
    },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('GCP CI release access with existing per-service secret scoping', () => {
  it('applies only the exact browser-approved service identity setup through hv_connections', async () => {
    initializeDatabase();
    try {
      const context = createCommandContext();
      const project = context.repos.projects.create({ name: 'example', gitRemoteUrl: 'https://github.com/owner/example',
        policies: { cloudPreparation: { cloudrun: {
          provider: 'cloudrun', version: 'gcp-cloudrun-v2', preparedAt: '2026-01-01T00:00:00.000Z', gcpProjectId: GCP_PROJECT_ID,
          deployServiceAccountEmail: DEPLOY_EMAIL, runtimeServiceAccountEmail: RUNTIME_EMAIL,
          requiredApis: [], requiredRoles: [], runtimeRequiredRoles: ['roles/cloudsql.client'],
        } } } });
      context.repos.environments.create({ projectId: project.id, name: 'staging' });
      new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({ version: 1, project: project.name,
        environments: { staging: { hosting: { provider: 'cloudrun', gcpRuntimeSecretGrants: 'per-secret' },
          services: { web: {}, worker: { workloadKind: 'worker', gcpRuntimeIdentity: 'dedicated' } } } } }));
      vi.spyOn(googleSignIn, 'getDefaultAdminAccessToken').mockResolvedValue('synthetic-token');
      const commands = new CommandRegistry();
      registerConnectionsTools(commands, context);
      const input = { action: 'prepare', provider: 'cloudrun', project: project.name, environment: 'staging', secretScopeAccess: 'lifecycle' };
      const preview = async () => {
        const result = await commands.execute('hv_connections', input);
        expect(result).toMatchObject({ ok: true, data: { planId: expect.stringMatching(/^setup-/) } });
        const data = result.data;
        if (!data || typeof data !== 'object' || !('planId' in data) || typeof data.planId !== 'string') throw new Error('Missing plan');
        return data.planId;
      };
      const resume = (gcpSetupPlanId: string) => commands.execute('hv_connections', { ...input, adminAuth: 'default', gcpSetupPlanId });
      const catalog = new LocalReviewCatalog(directory);
      const approve = (id: string) => {
        const approval = catalog.get(id)?.approval;
        if (!approval) throw new Error('Expected a reviewable plan');
        catalog.approve(id, approval.digest);
      };
      const first = await preview();
      expect(await resume(first)).toMatchObject({ ok: false, error: { message: expect.stringContaining('still need approval') } });
      approve(first);
      const current = await preview();
      approve(current);
      expect(await resume(first)).toMatchObject({ ok: false, error: { message: expect.stringContaining('still need approval') } });
      expect(appliedAddresses).toHaveLength(0);
      const email = gcpServiceIdentityEmail(GCP_PROJECT_ID, 'staging', 'worker');
      const projectFetch = fetch;
      vi.stubGlobal('fetch', async (url: string | URL | Request) => {
        const pathname = new URL(url instanceof Request ? url.url : url).pathname;
        if (pathname.endsWith(':getIamPolicy')) return Response.json({ etag: 'etag', bindings: [] });
        if (pathname.endsWith('/serviceAccounts/' + encodeURIComponent(email))) return Response.json({ name: 'projects/' + GCP_PROJECT_ID + '/serviceAccounts/' + email,
          projectId: GCP_PROJECT_ID, email, uniqueId: '1234567890' });
        return projectFetch(url);
      });
      const applied = await resume(current);
      expect(applied, applied.error?.message).toMatchObject({ ok: true, data: { planId: current } });
      expect(appliedAddresses).toHaveLength(1);
      expect(readVerifiedSecretScope(project.id, GCP_PROJECT_ID)?.accountIds).toEqual({ [email]: '1234567890' });
    } finally {
      SqliteAdapter.resetInstance();
      SecretStore.resetInstance();
    }
  });

  it('shows the account and each permission before approval, with exact roles available in the saved review and export', async () => {
    const configuration = buildSecretScopeConfiguration({ ...baseSecretScope, perSecret: true,
      ciReleaseServiceAccountEmail: ciReleaseIdentity(GCP_PROJECT_ID), runtimeExcludedSecretIds: [],
      identities: [{ ...baseSecretScope.identities[1]!, excludedSecretIds: [] }] });
    const preview = await setup.runGcpProjectSetup({ projectId: PROJECT_ID, projectName: 'Example', gcpProjectId: GCP_PROJECT_ID,
      contribution: { id: GCP_SECRET_SCOPE_CONTRIBUTION, configuration }, auth: { env: {}, redact: [] },
      authorization: { mode: 'preview' } });
    const catalog = new LocalReviewCatalog(directory);
    if (!preview.planId || !preview.htmlPath) throw new Error('Expected a saved setup report');
    const item = catalog.get(preview.planId);
    if (!item?.report || !item.approval) throw new Error('Expected an approvable setup');
    const html = reviewDetail(item, '/', '/reviews/' + preview.planId, [], 'csrf');
    const decision = html.slice(html.indexOf('<main'), html.indexOf('id="approval"'));
    expect(decision).toContain('worker');
    expect(decision).toContain('staging');
    expect(decision).toContain('Cloud SQL');
    expect(decision).toContain('project permissions');
    expect(decision).toContain('release');
    expect(decision).not.toMatch(/OpenTofu|roles\/|gserviceaccount|permission details are incomplete|Add cloud resources/);
    const links = [...decision.matchAll(/href="#action-(\d+)"/g)].map(match => match[1]);
    expect(new Set(links).size).toBe(6);
    for (const page of [html, fs.readFileSync(preview.htmlPath, 'utf8')]) {
      expect(page).not.toContain('Add cloud resources for the “Let Hypervibe');
      expect(page).not.toContain('The permission details are incomplete');
      for (const id of links) expect(page).toContain(`id="action-${id}"`);
      for (const fact of [WORKER_IDENTITY, DEPLOY_EMAIL, ciReleaseIdentity(GCP_PROJECT_ID),
        'roles/browser', 'roles/iam.serviceAccountViewer', 'roles/cloudsql.client', 'roles/iam.serviceAccountUser']) expect(page).toContain(fact);
    }
    // A saved display from before the richer review still matches. The approval binds the unmodified snapshot.
    expect(JSON.stringify(item.report)).not.toContain('setupAccess');
    expect(setupAccess({ ...item.report, cloudTarget: { provider: 'gcp', projectId: 'another-project' } }, configuration).size).toBe(0);
    const missing = reviewDetail({ ...item, setupAccess: undefined }, '/', '/reviews/' + preview.planId, [], 'csrf');
    expect(missing).toContain('The permission details are incomplete');
    expect(missing).not.toContain('Add cloud resources for the “Let Hypervibe');
    expect(missing).not.toContain('This permission cannot read secret values');
    const changed = JSON.parse(JSON.stringify(configuration));
    const resources = changed.files['project-setup.tf.json'].resource;
    resources.google_project_iam_member.secret_scope_policy_reader.condition[0].expression = 'unrecognized-private-text';
    resources.google_service_account_iam_member.hv_staging_worker_22222222_policy_reader.service_account_id = 'unknown-target';
    const incomplete = reviewDetail({ ...item, setupAccess: setupAccess(item.report, changed) }, '/', '/reviews/' + preview.planId, [], 'csrf');
    expect(incomplete).toContain('The permission details are incomplete');
    expect(incomplete).not.toMatch(/unrecognized-private-text|unknown-target|This permission cannot read secret values|roles\/browser|roles\/iam.serviceAccountViewer/);
    expect(() => catalog.approve(item.id, '0'.repeat(64))).toThrow('no longer awaiting approval');
    catalog.approve(preview.planId, item.approval.digest);
    expect(catalog.get(preview.planId)?.status).toBe('Approved');
  });

  it('retains the verified Google account ID privately when adding the release identity', async () => {
    const input = { ...baseSecretScope, perSecret: true as const, runtimeExcludedSecretIds: [],
      identities: [{ ...baseSecretScope.identities[1]!, excludedSecretIds: [] }] };
    const accountIds = { [WORKER_IDENTITY]: '1234567890' };
    writeManifest({ [GCP_SECRET_SCOPE_CONTRIBUTION]: buildSecretScopeConfiguration(input) });
    recordVerifiedSecretScope(PROJECT_ID, { ...input, accountIds }, directory);
    const observe = vi.fn(async () => [] as string[]);
    const preview = await grantCiReleaseAccess({ ...baseAccess, observeSecretScope: observe });
    const catalog = new LocalReviewCatalog(directory);
    catalog.approve(preview.planId!, catalog.get(preview.planId!)!.approval!.digest);
    const applied = await grantCiReleaseAccess({ ...baseAccess, authorization: { mode: 'browser_approval', planId: preview.planId! },
      observeSecretScope: observe });
    expect(applied.success).toBe(true);
    expect(observe).toHaveBeenCalledWith(baseAccess.adminToken, expect.objectContaining({ accountIds }));
    expect(readVerifiedSecretScope(PROJECT_ID, GCP_PROJECT_ID, directory)?.accountIds).toEqual(accountIds);
    expect(JSON.stringify(plannedConfigurations)).not.toContain('1234567890');
  });

  it('bundles per-service actAs grants, orders them after ci_release, discloses them in browser review, and keeps secret-scope verified', async () => {
    const initialSecretScope = buildSecretScopeConfiguration(baseSecretScope);
    writeManifest({ [GCP_SECRET_SCOPE_CONTRIBUTION]: initialSecretScope });
    recordVerifiedSecretScope(PROJECT_ID, baseSecretScope, directory);

    const observe = vi.fn(async () => [] as string[]);
    const preview = await grantCiReleaseAccess({ ...baseAccess, observeSecretScope: observe });
    expect(preview.planId).toBeDefined();
    expect(observe).not.toHaveBeenCalled();

    // Composed OpenTofu configuration must grant actAs on both per-service identities and depend on ci_release.
    const composed = plannedConfigurations.at(-1)!;
    const setupIam = (composed.files['project-setup.tf.json'] as {
      resource: { google_service_account_iam_member?: Record<string, { service_account_id: string; member: string; role: string; depends_on?: string[] }> };
    }).resource.google_service_account_iam_member ?? {};
    const ciMember = `serviceAccount:${ciReleaseIdentity(GCP_PROJECT_ID)}`;
    const actAsGrants = Object.values(setupIam).filter(entry => entry.member === ciMember && entry.role === 'roles/iam.serviceAccountUser');
    expect(actAsGrants.length).toBe(3); // shared runtime + web + worker
    for (const grant of actAsGrants) {
      expect(grant.depends_on).toContain('google_service_account.ci_release');
    }

    // Browser review must disclose every per-service identity alongside the shared runtime identity.
    const catalog = new LocalReviewCatalog(directory);
    const item = catalog.get(preview.planId!)!;
    const html = reviewDetail(item, '/', '/reviews/' + preview.planId!, [], 'csrf');
    expect(html).toContain(`${ciReleaseIdentity(GCP_PROJECT_ID)} may deploy revisions that run as ${RUNTIME_EMAIL}`);
    expect(html).toContain(`${ciReleaseIdentity(GCP_PROJECT_ID)} may deploy revisions that run as ${WEB_IDENTITY}`);
    expect(html).toContain(`${ciReleaseIdentity(GCP_PROJECT_ID)} may deploy revisions that run as ${WORKER_IDENTITY}`);

    // Preview does not prematurely update secret-scope-verified.json.
    expect(readVerifiedSecretScope(PROJECT_ID, GCP_PROJECT_ID, directory)?.ciReleaseServiceAccountEmail).toBeUndefined();

    // Approve and apply.
    catalog.approve(preview.planId!, item.approval!.digest);
    const applied = await grantCiReleaseAccess({
      ...baseAccess, authorization: { mode: 'browser_approval', planId: preview.planId! },
      observeSecretScope: observe,
    });
    expect(applied.success).toBe(true);
    expect(observe).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith(baseAccess.adminToken, expect.objectContaining({
      ciReleaseServiceAccountEmail: ciReleaseIdentity(GCP_PROJECT_ID),
    }));

    // Saved secret-scope contribution must stay compatible with readSecretScopeInput (DG-137) and match verified state.
    const savedSecretScope = setup.getGcpProjectSetupContribution(PROJECT_ID, GCP_PROJECT_ID, GCP_SECRET_SCOPE_CONTRIBUTION, directory)!;
    const parsedSaved = readSecretScopeInput(savedSecretScope);
    expect(parsedSaved?.ciReleaseServiceAccountEmail).toBe(ciReleaseIdentity(GCP_PROJECT_ID));
    const verifiedAfter = readVerifiedSecretScope(PROJECT_ID, GCP_PROJECT_ID, directory);
    expect(verifiedAfter).toEqual(parsedSaved);

    // Applied receipt now matches.
    expect(matchesAppliedCiReleaseAccess(baseAccess, {
      provider: ciWorkloadIdentityProvider(PROJECT_NUMBER),
      releaseIdentity: ciReleaseIdentity(GCP_PROJECT_ID),
    })).toBe(true);
  });

  it('treats an existing verified ci-release as incomplete when saved secret-scope lacks ciReleaseServiceAccountEmail', async () => {
    const ciConfig = buildCiReleaseConfiguration({ ...baseAccess, projectId: GCP_PROJECT_ID, projectNumber: PROJECT_NUMBER });
    writeManifest({
      [GCP_SECRET_SCOPE_CONTRIBUTION]: buildSecretScopeConfiguration(baseSecretScope),
      'ci-release': ciConfig,
    }, configurationDigest(ciConfig));
    recordVerifiedSecretScope(PROJECT_ID, baseSecretScope, directory);

    expect(matchesAppliedCiReleaseAccess(baseAccess, {
      provider: ciWorkloadIdentityProvider(PROJECT_NUMBER),
      releaseIdentity: ciReleaseIdentity(GCP_PROJECT_ID),
    })).toBe(false);

    // Even if ci-release actions are noop, missing extraContributions actions must not report ciReleaseAlreadyCurrent.
    allNoop = true;
    omitExtraActions = true;
    const preview = await grantCiReleaseAccess(baseAccess);
    expect(preview.ciReleaseAlreadyCurrent).toBeUndefined();
  });

  it('fails closed when post-apply secret-scope verification reports a problem and recovers on retry once clean', async () => {
    writeManifest({ [GCP_SECRET_SCOPE_CONTRIBUTION]: buildSecretScopeConfiguration(baseSecretScope) });
    recordVerifiedSecretScope(PROJECT_ID, baseSecretScope, directory);

    const preview = await grantCiReleaseAccess(baseAccess);
    const catalog = new LocalReviewCatalog(directory);
    const item = catalog.get(preview.planId!)!;
    catalog.approve(preview.planId!, item.approval!.digest);

    await expect(grantCiReleaseAccess({
      ...baseAccess, authorization: { mode: 'browser_approval', planId: preview.planId! },
      observeSecretScope: async () => ['Unexpected project policy binding.'],
    })).rejects.toThrow(/Unexpected project policy binding/);

    // Verification record stayed on the prior verified input, so matchesAppliedCiReleaseAccess remains false.
    expect(readVerifiedSecretScope(PROJECT_ID, GCP_PROJECT_ID, directory)?.ciReleaseServiceAccountEmail).toBeUndefined();
    expect(matchesAppliedCiReleaseAccess(baseAccess, {
      provider: ciWorkloadIdentityProvider(PROJECT_NUMBER),
      releaseIdentity: ciReleaseIdentity(GCP_PROJECT_ID),
    })).toBe(false);

    // On retry, Google already has all resources (noop), live verification passes, and secret-scope-verified.json updates.
    allNoop = true;
    const recovered = await grantCiReleaseAccess({
      ...baseAccess, observeSecretScope: async () => [],
    });
    expect(recovered.ciReleaseAlreadyCurrent).toBe(true);
    expect(readVerifiedSecretScope(PROJECT_ID, GCP_PROJECT_ID, directory)?.ciReleaseServiceAccountEmail).toBe(ciReleaseIdentity(GCP_PROJECT_ID));
    expect(matchesAppliedCiReleaseAccess(baseAccess, {
      provider: ciWorkloadIdentityProvider(PROJECT_NUMBER),
      releaseIdentity: ciReleaseIdentity(GCP_PROJECT_ID),
    })).toBe(true);
  });

  it('does not promote an unverified secret-scope contribution to verified during CI apply', async () => {
    writeManifest({ [GCP_SECRET_SCOPE_CONTRIBUTION]: buildSecretScopeConfiguration(baseSecretScope) });
    const observe = vi.fn(async () => [] as string[]);

    const preview = await grantCiReleaseAccess({ ...baseAccess, observeSecretScope: observe });
    const catalog = new LocalReviewCatalog(directory);
    const item = catalog.get(preview.planId!)!;
    catalog.approve(preview.planId!, item.approval!.digest);

    const applied = await grantCiReleaseAccess({
      ...baseAccess, authorization: { mode: 'browser_approval', planId: preview.planId! },
      observeSecretScope: observe,
    });
    expect(applied.success).toBe(true);
    expect(observe).not.toHaveBeenCalled();
    expect(readVerifiedSecretScope(PROJECT_ID, GCP_PROJECT_ID, directory)).toBeUndefined();
    const savedSecretScope = setup.getGcpProjectSetupContribution(PROJECT_ID, GCP_PROJECT_ID, GCP_SECRET_SCOPE_CONTRIBUTION, directory)!;
    expect(readSecretScopeInput(savedSecretScope)?.ciReleaseServiceAccountEmail).toBe(ciReleaseIdentity(GCP_PROJECT_ID));
  });

  it('does not mutate secret-scope contributions during composition and includes service identities in previewCiReleaseAccess', () => {
    const secretScopeWithCi = buildSecretScopeConfiguration({ ...baseSecretScope, ciReleaseServiceAccountEmail: ciReleaseIdentity(GCP_PROJECT_ID) });
    const snapshot = structuredClone(secretScopeWithCi);
    const ciConfig = buildCiReleaseConfiguration({ ...baseAccess, projectId: GCP_PROJECT_ID, projectNumber: PROJECT_NUMBER });
    setup.composeGcpProjectConfiguration({ [GCP_SECRET_SCOPE_CONTRIBUTION]: secretScopeWithCi, 'ci-release': ciConfig }, 'ci-release');
    expect(secretScopeWithCi).toEqual(snapshot);
    expect(readSecretScopeInput(secretScopeWithCi)).toBeDefined();

    const preview = previewCiReleaseAccess(
      GCP_PROJECT_ID, baseAccess.repository, RUNTIME_EMAIL, baseAccess.releases, undefined, [WEB_IDENTITY, WORKER_IDENTITY],
    );
    expect(preview.grants).toContain(`${ciReleaseIdentity(GCP_PROJECT_ID)} may deploy revisions that run as ${WEB_IDENTITY}`);
    expect(preview.grants).toContain(`${ciReleaseIdentity(GCP_PROJECT_ID)} may deploy revisions that run as ${WORKER_IDENTITY}`);
  });
});
