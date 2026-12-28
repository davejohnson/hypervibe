import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import '../../../adapters/providers/gcp/cloudrun.adapter.js';
import { GoogleAuth } from 'google-auth-library';
import * as googleSignIn from '../../../adapters/providers/gcp/google-browser-signin.js';
import { runCloudPrepare, verifyAndRecordBootstrapPreparation } from '../cloud-prepare.execute.js';
import { getCloudPreparation, getCloudPrepareProfile, isCloudPrepared, withCloudPreparationRecord } from '../cloud-prepare.js';

const setup = vi.hoisted(() => vi.fn(async (_params: unknown) => ({ success: true, mode: 'preview', planId: 'saved-setup', htmlPath: undefined as string | undefined, actions: [] as unknown[], error: undefined as string | undefined })));
const contribution = vi.hoisted(() => vi.fn());
vi.mock('../gcp-project-setup.service.js', () => ({ runGcpProjectSetup: setup, getGcpProjectSetupContribution: contribution,
  getGcpProjectSetupContributions: () => ({}), hasGcpProjectSetup: () => true }));
vi.mock('google-auth-library', () => ({ GoogleAuth: class {
  async getClient() { return { getAccessToken: async () => ({ token: 'private-admin-token' }) }; }
} }));

const RUNTIME_SERVICE_ACCOUNT_EMAIL =
  'hypervibe-runtime@hls-property-care.iam.gserviceaccount.com';
const DEPLOY_SERVICE_ACCOUNT_EMAIL =
  'hypervibe-hls-deploy@hls-property-care.iam.gserviceaccount.com';

describe('runCloudPrepare', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', undefined);
    vi.stubEnv('google_application_credentials', undefined);
    contribution.mockReset();
    setup.mockReset();
    setup.mockResolvedValue({ success: true, mode: 'preview', planId: 'saved-setup', htmlPath: '/reports/saved-setup.html', actions: [], error: undefined });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-cloud-prepare-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedProject(runtimeServiceAccountEmail?: string, deployClientId?: string, scope = 'davejohnson/hls-property-care') {
    const projectRepo = new ProjectRepository();
    const connectionRepo = new ConnectionRepository();
    const project = projectRepo.create({
      name: 'hls-property-care',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'git@github.com:davejohnson/hls-property-care.git',
    });
    const connection = connectionRepo.create({
      provider: 'cloudrun',
      scope,
      credentialsEncrypted: getSecretStore().encryptObject({
        projectId: 'hls-property-care',
        runtimeServiceAccountEmail,
        region: 'us-central1',
        credentials: JSON.stringify({
          type: 'service_account',
          project_id: 'hls-property-care',
          private_key: 'not-used',
          ...(deployClientId && { client_id: deployClientId }),
          client_email: 'hypervibe-hls-deploy@hls-property-care.iam.gserviceaccount.com',
        }),
      }),
    });
    if (scope.includes('#gcp:')) connectionRepo.updateStatus(connection.id, 'verified');
    return project;
  }

  it.each([
    ['check', '10000', 'present'],
    ['lifecycle', '10000', 'present'],
    ['check', '20000', 'unknown'],
  ] as const)('reads worker grants before approval (%s, deployment client %s)', async (workerAccess, observedClientId, deployStatus) => {
    const project = seedProject(RUNTIME_SERVICE_ACCOUNT_EMAIL, '10000');
    const deploy = 'serviceAccount:' + DEPLOY_SERVICE_ACCOUNT_EMAIL;
    const runtime = 'serviceAccount:' + RUNTIME_SERVICE_ACCOUNT_EMAIL;
    const agent = 'serviceAccount:service-12345@gcp-sa-workflows.iam.gserviceaccount.com';
    const service = 'workflows.googleapis.com';
    const unexpected: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/projects/' + project.name)) {
        return Response.json({ name: 'projects/12345', projectId: project.name, state: 'ACTIVE' });
      }
      if (method === 'GET' && url.endsWith('/services/' + service)) {
        return Response.json({ name: 'projects/12345/services/' + service, parent: 'projects/12345', config: { name: service }, state: 'ENABLED' });
      }
      if (method === 'POST' && url.endsWith('/projects/' + project.name + ':getIamPolicy') && JSON.parse(String(init?.body)).options.requestedPolicyVersion === 3) {
        return Response.json({ etag: 'p', version: 3, bindings: [
          { role: 'roles/workflows.editor', members: [deploy] },
          { role: 'roles/workflows.invoker', members: [runtime], condition: { expression: 'false' } },
          { role: 'roles/cloudsql.instanceUser', members: [deploy] },
          { role: 'roles/secretmanager.secretAccessor', members: [runtime] },
          { role: 'roles/cloudsql.client', members: [deploy] },
          { role: 'roles/cloudsql.client', members: [runtime], condition: { expression: 'false' } },
          { role: 'roles/workflows.serviceAgent', members: [agent] },
        ] });
      }
      if (method === 'GET' && decodeURIComponent(url).endsWith('/serviceAccounts/' + DEPLOY_SERVICE_ACCOUNT_EMAIL)) {
        return Response.json({ name: 'projects/' + project.name + '/serviceAccounts/' + DEPLOY_SERVICE_ACCOUNT_EMAIL,
          projectId: project.name, uniqueId: '87654321', email: DEPLOY_SERVICE_ACCOUNT_EMAIL, oauth2ClientId: observedClientId });
      }
      if (method === 'GET' && decodeURIComponent(url).endsWith('/serviceAccounts/' + RUNTIME_SERVICE_ACCOUNT_EMAIL)) {
        return Response.json({ name: 'projects/' + project.name + '/serviceAccounts/' + RUNTIME_SERVICE_ACCOUNT_EMAIL,
          projectId: project.name, uniqueId: '12345678', email: RUNTIME_SERVICE_ACCOUNT_EMAIL });
      }
      const requestUrl = new URL(url);
      if (method === 'POST' && requestUrl.pathname.endsWith('/serviceAccounts/12345678:getIamPolicy')
        && requestUrl.searchParams.get('options.requestedPolicyVersion') === '3') {
        return Response.json({ error: { message: 'private-provider-text' } }, { status: 403 });
      }
      unexpected.push(method + ' ' + url);
      throw new Error('Unexpected request');
    }));
    const result = await runCloudPrepare({ project, provider: 'cloudrun', workerAccess, adminAccessToken: 'private-token' });
    expect(result).toMatchObject({ success: true, mode: workerAccess === 'check' ? 'inspection' : 'preview',
      workerAccessObservation: { projectId: project.name, readIssues: [{ read: 'runtime_iam_policy', cause: 'access_denied' }],
        runtimeBaseProjectGrants: [
          { resource: 'projects/' + project.name, role: 'roles/cloudsql.client', member: runtime, status: 'absent' },
          { resource: 'projects/' + project.name, role: 'roles/secretmanager.secretAccessor', member: runtime, status: 'present' },
        ], checks: [
        { service, status: 'present' },
        { role: 'roles/workflows.editor', member: deploy, status: deployStatus },
        { role: 'roles/workflows.invoker', member: runtime, status: 'absent' },
        { role: 'roles/cloudsql.instanceUser', member: runtime, status: 'absent' },
        { role: 'roles/iam.serviceAccountUser', member: runtime, status: 'unknown' },
        { role: 'roles/workflows.serviceAgent', member: agent, status: 'present' },
      ] } });
    expect(unexpected).toEqual([]);
    expect(setup).toHaveBeenCalledTimes(workerAccess === 'check' ? 0 : 1);
    expect(JSON.stringify(result)).not.toMatch(/private-token|private-provider-text/);
    expect(getCloudPreparation(new ProjectRepository().findById(project.id)!, 'cloudrun')).toBeNull();
  });

  it('inspects the same verified repository key as launch when both spelling variants exist', async () => {
    const project = seedProject(RUNTIME_SERVICE_ACCOUNT_EMAIL, '10000');
    const connections = new ConnectionRepository();
    const exact = connections.findByProviderAndScope('cloudrun', 'davejohnson/hls-property-care')!;
    connections.updateStatus(exact.id, 'verified');
    connections.upsertVerifiedBatch([{ provider: 'cloudrun', scope: 'github.com/davejohnson/hls-property-care',
      credentialsEncrypted: getSecretStore().encryptObject({ projectId: project.name, runtimeServiceAccountEmail: RUNTIME_SERVICE_ACCOUNT_EMAIL,
        credentials: JSON.stringify({ type: 'service_account', project_id: project.name, client_email: 'former-deployer@hls-property-care.iam.gserviceaccount.com', client_id: '20000' }) }) }]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    const result = await runCloudPrepare({ project, provider: 'cloudrun', workerAccess: 'check', adminAccessToken: 'test' });
    expect(result).toMatchObject({ workerAccessObservation: { checks: expect.arrayContaining([
      expect.objectContaining({ role: 'roles/workflows.editor', member: 'serviceAccount:' + DEPLOY_SERVICE_ACCOUNT_EMAIL }),
    ]) } });
    expect(setup).not.toHaveBeenCalled();
  });
  it('keeps grants for a replacement runtime account unknown even when its email still has the roles', async () => {
    const project = seedProject(RUNTIME_SERVICE_ACCOUNT_EMAIL);
    const runtime = 'serviceAccount:' + RUNTIME_SERVICE_ACCOUNT_EMAIL;
    new ProjectRepository().update(project.id, {
      policies: withCloudPreparationRecord(project.policies, 'cloudrun', {
        provider: 'cloudrun', version: 'v1', preparedAt: '2026-01-01T00:00:00Z', gcpProjectId: project.name,
        deployServiceAccountEmail: DEPLOY_SERVICE_ACCOUNT_EMAIL, runtimeServiceAccountEmail: RUNTIME_SERVICE_ACCOUNT_EMAIL,
        runtimeServiceAccountUniqueId: '111111', requiredApis: [], requiredRoles: [],
      }),
    });
    const refreshed = new ProjectRepository().findById(project.id)!;
    const request = vi.fn(async (url: string) => {
      if (url.endsWith('/projects/' + project.name)) return Response.json({ name: 'projects/12345', projectId: project.name, state: 'ACTIVE' });
      if (url.endsWith(':getIamPolicy')) return Response.json({ etag: 'project', version: 1,
        bindings: ['roles/workflows.invoker', 'roles/cloudsql.instanceUser', 'roles/secretmanager.secretAccessor'].map(role => ({ role, members: [runtime] })) });
      if (url.includes('/serviceAccounts/')) return Response.json({ projectId: project.name,
        name: 'projects/' + project.name + '/serviceAccounts/' + RUNTIME_SERVICE_ACCOUNT_EMAIL, email: RUNTIME_SERVICE_ACCOUNT_EMAIL, uniqueId: '222222' });
      return new Response(null, { status: 403 });
    });
    vi.stubGlobal('fetch', request);
    const result = await runCloudPrepare({ project: refreshed, provider: 'cloudrun', workerAccess: 'check', adminAccessToken: 'token' });
    const observed = result.workerAccessObservation as { checks: { member?: string; status: string }[] };
    expect(observed.checks.filter(item => item.member === runtime).map(item => item.status)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(observed).toMatchObject({ runtimeBaseProjectGrants: [
      { role: 'roles/cloudsql.client', status: 'unknown' },
      { role: 'roles/secretmanager.secretAccessor', status: 'unknown' },
    ] });
    expect(request.mock.calls.some(([url]) => url.includes('222222:getIamPolicy'))).toBe(false);
  });

  it('leaves unverified worker items unknown and never turns a standalone check into setup', async () => {
    const project = seedProject(RUNTIME_SERVICE_ACCOUNT_EMAIL);
    const request = vi.fn(async () => Response.json({ name: 'projects/12345', projectId: 'a-different-project', state: 'ACTIVE' }));
    vi.stubGlobal('fetch', request);
    const input = { project, provider: 'cloudrun', workerAccess: 'check' as const, adminAccessToken: 'test-token' };
    const checked = await runCloudPrepare(input);
    const observation = checked.workerAccessObservation as { allPresent: boolean; checks: { status: string }[] };
    expect(observation.allPresent).toBe(false);
    expect(observation.checks.map(item => item.status)).toEqual(Array(6).fill('unknown'));
    for (const options of [
      { authorization: { mode: 'explicit_confirm' as const } },
      { authorization: { mode: 'browser_approval' as const, planId: 'previous-plan' } },
      { gcsAccess: 'lifecycle' as const },
    ]) {
      expect(await runCloudPrepare({ ...input, ...options })).toMatchObject({ success: false });
    }
    const authFailure = await runCloudPrepare({ ...input, adminAccessToken: undefined,
      defaultAdminAccessTokenProvider: async () => { throw new Error('private-provider-text'); } });
    expect(authFailure).toMatchObject({ success: false, mode: 'inspection' });
    expect(JSON.stringify(authFailure)).not.toMatch(/private-provider-text|setIamPolicy|services.enable|confirm=true/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(setup).not.toHaveBeenCalled();
  });

  it('keeps setup and worker recovery in the selected Google session', async () => {
    const project = seedProject(RUNTIME_SERVICE_ACCOUNT_EMAIL);
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '/private/session-file.json');
    vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('invalid_grant private-google-details'));
    vi.spyOn(googleSignIn, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'test-client' });
    const browser = vi.spyOn(googleSignIn, 'signInWithGoogle').mockResolvedValue('another-account');
    const fetch = vi.fn().mockRejectedValue(new Error('Unexpected Google request'));
    vi.stubGlobal('fetch', fetch);
    for (const workerAccess of [undefined, 'check'] as const) {
      const result = await runCloudPrepare({ project, provider: 'cloudrun', workerAccess });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).toContain('GOOGLE_APPLICATION_CREDENTIALS');
      expect(JSON.stringify(result)).not.toMatch(/gcloud auth application-default|session-file|private-google-details/);
    }
    expect(browser).not.toHaveBeenCalled();
    expect(setup).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([true, false])('retries a failed Google login as a new preview without transferring approval (selected=%s)', async selected => {
    const project = seedProject();
    if (selected) vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '/private/session-file.json');
    const failed = await runCloudPrepare({ project, provider: 'cloudrun', region: 'us-west1',
      authorization: { mode: 'explicit_confirm', planId: 'previous-plan' },
      adminAuth: 'default',
      defaultAdminAccessTokenProvider: async () => { throw new Error('Could not load the default credentials'); } });
    expect(failed.success).toBe(false);
    expect(setup).not.toHaveBeenCalled();
    const { credentialExample, retryCall } = failed.adminCredentialSetup as {
      credentialExample: string; retryCall: { project: string; provider: string; action: string; region: string };
    };
    expect(retryCall).toEqual({ project: project.name, provider: 'cloudrun', action: 'prepare', region: 'us-west1' });
    expect(credentialExample).toBe(`hv_connections project="${project.name}" provider="cloudrun" action="prepare" region="us-west1"`);
    const preview = await runCloudPrepare({ ...retryCall, project, defaultAdminAccessTokenProvider: async () => 'renewed' });
    expect(preview).toMatchObject({ success: true, mode: 'preview', requiresConfirmation: true });
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ authorization: { mode: 'preview' } }));
    expect(setup.mock.calls[0][0]).not.toHaveProperty('gcpSetupPlanId');
  });

  it('recovers a standalone worker check when Google browser sign-in is unconfigured', async () => {
    const project = seedProject(RUNTIME_SERVICE_ACCOUNT_EMAIL);
    vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('Could not load the default credentials'));
    vi.spyOn(googleSignIn, 'configuredGoogleOAuthClient').mockReturnValue(undefined);
    const reads = vi.fn();
    vi.stubGlobal('fetch', reads);

    const result = await runCloudPrepare({ project, provider: 'cloudrun', workerAccess: 'check' });

    expect(result).toMatchObject({ success: false, mode: 'inspection', nextStep: expect.stringContaining('gcloud auth application-default login') });
    expect(result.nextStep).toContain('worker access check');
    expect(JSON.stringify(result)).not.toContain('confirm=true');
    expect(reads).not.toHaveBeenCalled();
    expect(setup).not.toHaveBeenCalled();
  });

  it('previews the bootstrap plan from the existing Cloud Run deploy connection', async () => {
    const project = seedProject();

    const payload = await runCloudPrepare({ project, provider: 'cloudrun' });

    expect(payload).toMatchObject({
      success: true,
      mode: 'preview',
      htmlPath: '/reports/saved-setup.html',
      plan: {
        provider: 'cloudrun',
        version: 'gcp-cloudrun-v2',
        gcpProjectId: 'hls-property-care',
        deployServiceAccountEmail: 'hypervibe-hls-deploy@hls-property-care.iam.gserviceaccount.com',
        member: 'serviceAccount:hypervibe-hls-deploy@hls-property-care.iam.gserviceaccount.com',
      },
    });
    const plan = payload.plan as { enableApis: string[]; grantRoles: string[] };
    expect(plan.enableApis).toContain('cloudscheduler.googleapis.com');
    expect(plan.grantRoles).toContain('roles/logging.viewAccessor');
    expect(plan.grantRoles).toContain('roles/cloudscheduler.admin');
    expect(plan.grantRoles).toContain('roles/iam.serviceAccountUser');
    expect(plan.enableApis).not.toContain('storage.googleapis.com');
    expect(plan.enableApis).not.toContain('redis.googleapis.com');
    expect(plan.enableApis).not.toContain('pubsub.googleapis.com');
    expect(plan.grantRoles).not.toContain('roles/storage.viewer');
    expect(plan.grantRoles).not.toContain('roles/storage.admin');
    expect(plan.grantRoles).not.toContain('roles/redis.viewer');
    expect(plan.grantRoles).not.toContain('roles/redis.admin');
    expect(plan.grantRoles).not.toContain('roles/pubsub.editor');
  });

  it('requires a dedicated connection or explicit target identities before accessing Google', async () => {
    const project = seedProject();
    const authorize = vi.fn(async () => 'test-token');
    const result = await runCloudPrepare({ project, provider: 'cloudrun', environmentProjectId: 'app-production',
      defaultAdminAccessTokenProvider: authorize });
    expect(result.success).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
    expect(setup).not.toHaveBeenCalled();
  });

  it('rejects conflicting native project selections before authorization or bootstrap verification', async () => {
    const project = seedProject();
    const authorize = vi.fn(async () => 'test-token');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runCloudPrepare({ project, provider: 'cloudrun', gcpProjectId: 'hls-property-care',
      environmentProjectId: 'app-production', defaultAdminAccessTokenProvider: authorize });
    expect(result.success).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
    await expect(verifyAndRecordBootstrapPreparation(project, 'test-token', 'hls-property-care',
      DEPLOY_SERVICE_ACCOUNT_EMAIL, RUNTIME_SERVICE_ACCOUNT_EMAIL, 'us-central1', 'app-production')).rejects.toThrow(/project/i);
    expect(fetch).not.toHaveBeenCalled();
    expect(setup).not.toHaveBeenCalled();
  });

  it.each(['app-production', 'other-project'])('uses exact project-scoped credentials and checks the nested key project (%s)', async (keyProject) => {
    const project = seedProject();
    const projectId = 'app-production';
    const email = `app-deploy@${projectId}.iam.gserviceaccount.com`;
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'cloudrun', scope: 'davejohnson/hls-property-care#gcp:app-production',
      credentialsEncrypted: getSecretStore().encryptObject({ projectId, credentials: JSON.stringify({
        type: 'service_account', project_id: keyProject, client_email: email, private_key: 'unused',
      }) }) }]);
    const result = await runCloudPrepare({ project, provider: 'cloudrun', environmentProjectId: projectId, adminAccessToken: 'test-token' });
    if (keyProject === projectId) {
      expect(result).toMatchObject({ success: true, plan: { gcpProjectId: projectId, deployServiceAccountEmail: email } });
      expect(setup).toHaveBeenCalledWith(expect.objectContaining({ gcpProjectId: projectId }));
    } else {
      expect(result.success).toBe(false);
      expect(setup).not.toHaveBeenCalled();
    }
  });

  it('separates least-privilege workload roles from the deploy identity', async () => {
    const project = seedProject();

    const payload = await runCloudPrepare({
      project,
      provider: 'cloudrun',
      runtimeServiceAccountEmail: RUNTIME_SERVICE_ACCOUNT_EMAIL,
    });

    const plan = payload.plan as {
      deployServiceAccountEmail: string;
      runtimeServiceAccountEmail: string;
      member: string;
      runtimeMember: string;
      grantRoles: string[];
      revokeRoles: string[];
      runtimeGrantRoles: string[];
      runtimeServiceAccountGrantRoles: string[];
    };
    expect(plan.runtimeServiceAccountEmail).toBe(RUNTIME_SERVICE_ACCOUNT_EMAIL);
    expect(plan.runtimeMember).toBe(`serviceAccount:${RUNTIME_SERVICE_ACCOUNT_EMAIL}`);
    expect(plan.grantRoles).toContain('roles/run.admin');
    expect(plan.grantRoles).toContain('roles/cloudsql.admin');
    expect(plan.grantRoles).not.toContain('roles/cloudsql.client');
    expect(plan.grantRoles).not.toContain('roles/iam.serviceAccountUser');
    expect(plan.revokeRoles).toEqual(['roles/iam.serviceAccountUser']);
    expect(plan.runtimeGrantRoles).toEqual([
      'roles/cloudsql.client',
      'roles/secretmanager.secretAccessor',
    ]);
    expect(plan.runtimeServiceAccountGrantRoles).toEqual([
      'roles/iam.serviceAccountUser',
    ]);
    expect(plan.runtimeMember).not.toBe(plan.member);
  });

  it('requires v2 exact runtime access evidence while retaining no-runtime compatibility', () => {
    const profile = getCloudPrepareProfile('cloudrun')!;
    const record = {
      provider: 'cloudrun',
      version: 'gcp-cloudrun-v2',
      preparedAt: '2026-09-10T00:00:00.000Z',
      gcpProjectId: 'hls-property-care',
      deployServiceAccountEmail: DEPLOY_SERVICE_ACCOUNT_EMAIL,
      requiredApis: [...profile.requiredApis],
      requiredRoles: [...profile.requiredRoles],
    };
    const projectWith = (cloudrun: Record<string, unknown>) => ({
      policies: { cloudPreparation: { cloudrun } },
    });

    expect(isCloudPrepared(projectWith(record), 'cloudrun')).toBe(true);
    expect(isCloudPrepared(projectWith({ ...record, version: 'gcp-cloudrun-v1' }), 'cloudrun'))
      .toBe(false);

    const exactRuntimeRecord = {
      ...record,
      runtimeServiceAccountEmail: RUNTIME_SERVICE_ACCOUNT_EMAIL,
      runtimeServiceAccountUniqueId: '123456789012345678901',
      requiredRoles: record.requiredRoles.filter((role) => ![
        'roles/cloudsql.client',
        'roles/secretmanager.secretAccessor',
        'roles/iam.serviceAccountUser',
      ].includes(role)),
      runtimeRequiredRoles: [
        'roles/cloudsql.client',
        'roles/secretmanager.secretAccessor',
      ],
      runtimeServiceAccountAccessRoles: ['roles/iam.serviceAccountUser'],
    };
    expect(isCloudPrepared(projectWith(exactRuntimeRecord), 'cloudrun')).toBe(true);
    expect(isCloudPrepared(projectWith({
      ...exactRuntimeRecord,
      runtimeServiceAccountUniqueId: undefined,
    }), 'cloudrun')).toBe(false);
    expect(isCloudPrepared(projectWith({
      ...exactRuntimeRecord,
      requiredRoles: [...exactRuntimeRecord.requiredRoles, 'roles/iam.serviceAccountUser'],
    }), 'cloudrun')).toBe(false);
  });

  it('previews least-privilege GCS inspection separately from lifecycle access', async () => {
    const project = seedProject();

    const inspected = await runCloudPrepare({ project, provider: 'cloudrun', gcsAccess: 'inspect' });
    const inspectPlan = inspected.plan as { enableApis: string[]; grantRoles: string[]; gcsAccess: string };
    expect(inspectPlan).toMatchObject({ gcsAccess: 'inspect' });
    expect(inspectPlan.enableApis).toEqual(['storage.googleapis.com']);
    expect(inspectPlan.grantRoles).toEqual(['roles/storage.viewer']);

    const lifecycle = await runCloudPrepare({ project, provider: 'cloudrun', gcsAccess: 'lifecycle' });
    const lifecyclePlan = lifecycle.plan as { enableApis: string[]; grantRoles: string[]; gcsAccess: string };
    expect(lifecyclePlan).toMatchObject({ gcsAccess: 'lifecycle' });
    expect(lifecyclePlan.enableApis).toEqual(['storage.googleapis.com']);
    expect(lifecyclePlan.grantRoles).toEqual(['roles/storage.admin']);
  });

  it('previews project-scoped object access on the runtime identity separately from storage administration', async () => {
    const project = seedProject();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runCloudPrepare({ project, provider: 'cloudrun', gcsAccess: 'lifecycle',
      runtimeServiceAccountEmail: RUNTIME_SERVICE_ACCOUNT_EMAIL });
    expect(result).toMatchObject({ mode: 'preview', plan: {
      grantRoles: ['roles/storage.admin'], runtimeGrantRoles: ['roles/storage.objectUser'],
      runtimeGrantScope: 'project',
      runtimeMember: `serviceAccount:${RUNTIME_SERVICE_ACCOUNT_EMAIL}`,
    } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('prepares Google HTTPS access as a separate deployment identity contribution', async () => {
    const project = seedProject(undefined, undefined, 'davejohnson/hls-property-care#gcp:hls-property-care');
    const input = { project, provider: 'cloudrun', environmentName: 'production', environmentProjectId: 'hls-property-care', frontendAccess: 'lifecycle' as const };
    const preview = await runCloudPrepare(input);
    expect(preview.plan).toMatchObject({ frontendAccess: 'lifecycle', enableApis: ['certificatemanager.googleapis.com', 'compute.googleapis.com'],
      grantRoles: ['roles/certificatemanager.owner','roles/compute.loadBalancerAdmin'], runtimeGrantRoles: [] });
    for (const extra of [{ environmentProjectId: undefined }, { deployServiceAccountEmail: RUNTIME_SERVICE_ACCOUNT_EMAIL }, { runtimeServiceAccountEmail: DEPLOY_SERVICE_ACCOUNT_EMAIL }, { authorization: { mode: 'explicit_confirm' as const } }, { authorization: { mode: 'explicit_confirm' as const, planId: 'unused' } }]) {
      const refused = await runCloudPrepare({ ...input, ...extra });
      expect(refused).toMatchObject({ success: false, error: expect.stringMatching(/browser approval|saved deployment identity/) });
    }
    const mixed = await runCloudPrepare({ project, provider: 'cloudrun', frontendAccess: 'lifecycle', queueAccess: 'lifecycle' });
    expect(mixed).toMatchObject({ success: false });
  });

  it('keeps Memorystore and Pub/Sub preparation independently explicit', async () => {
    const project = seedProject();

    const inspected = await runCloudPrepare({
      project,
      provider: 'cloudrun',
      memorystoreAccess: 'inspect',
    });
    const inspectPlan = inspected.plan as {
      enableApis: string[];
      grantRoles: string[];
      memorystoreAccess: string;
    };
    expect(inspectPlan).toMatchObject({ memorystoreAccess: 'inspect' });
    expect(inspectPlan.enableApis).toEqual(['compute.googleapis.com', 'redis.googleapis.com']);
    expect(inspectPlan.grantRoles).toEqual(['roles/compute.networkViewer', 'roles/redis.viewer']);

    const queue = await runCloudPrepare({
      project,
      provider: 'cloudrun',
      queueAccess: 'lifecycle',
    });
    const queuePlan = queue.plan as {
      enableApis: string[];
      grantRoles: string[];
      queueAccess: string;
      runtimeServiceAccountGrantRoles: string[];
    };
    expect(queuePlan).toMatchObject({ queueAccess: 'lifecycle' });
    expect(queuePlan.enableApis).toEqual(['pubsub.googleapis.com']);
    expect(queuePlan.grantRoles).toEqual(['roles/pubsub.editor']);
    expect(queuePlan.runtimeServiceAccountGrantRoles).toEqual([]);

    const removal = await runCloudPrepare({
      project,
      provider: 'cloudrun',
      queueAccess: 'remove',
    });
    expect(removal.plan).toMatchObject({
      enableApis: [],
      grantRoles: [],
      revokeRoles: ['roles/pubsub.editor'],
      queueAccess: 'remove',
    });
  });

  it('requires admin credentials when confirming', async () => {
    const project = seedProject();
    const payload = await runCloudPrepare({ project, provider: 'cloudrun', authorization: { mode: 'explicit_confirm' } });
    expect(payload.success).toBe(false);
    expect(String(payload.error)).toContain('adminAuth="default"');

    const cleanup = await runCloudPrepare({
      project,
      provider: 'cloudrun',
      queueAccess: 'remove',
      authorization: { mode: 'explicit_confirm' },
    });
    expect(cleanup.requiredAdminPermissions).toEqual([
      'resourcemanager.projects.getIamPolicy',
      'resourcemanager.projects.setIamPolicy',
    ]);
  });
  it('sends only the selected add-on to the saved project setup boundary', async () => {
    const project = seedProject();
    await runCloudPrepare({ project, provider: 'cloudrun', gcsAccess: 'inspect', adminAccessToken: 'private-admin-token' });
    const submitted = setup.mock.lastCall?.[0] as { authorization: { mode: string }; contribution: { id: string; configuration: { files: unknown; resources: unknown } }; auth: { env: unknown } };
    expect(submitted.authorization).toEqual({ mode: 'preview' });
    expect(submitted.contribution.id).toBe('prepare-gcs-inspect');
    expect(JSON.stringify(submitted.contribution)).toContain('roles/storage.viewer');
    expect(JSON.stringify(submitted.contribution)).not.toContain('roles/pubsub.editor');
    expect(JSON.stringify(submitted.contribution)).not.toContain('private-admin-token');
  });

  it('returns a blocked engine confirmation without making provider calls or recording access', async () => {
    setup.mockResolvedValue({ success: false, mode: 'confirm', planId: 'saved-setup', htmlPath: undefined, actions: [], error: 'Preview the exact setup again.' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const project = seedProject();
    const result = await runCloudPrepare({ project, provider: 'cloudrun', gcsAccess: 'inspect', adminAccessToken: 'private-admin-token', authorization: { mode: 'explicit_confirm' } });
    expect(result).toMatchObject({ success: false, error: 'Preview the exact setup again.' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(new ProjectRepository().findById(project.id)?.policies.cloudPreparation).toBeUndefined();
  });

  it.each([true, false])('verifies role convergence after engine apply before recording preparation (converged=%s)', async (converged) => {
    setup.mockResolvedValue({ success: true, mode: 'confirm', planId: 'saved-setup', htmlPath: '/reports/saved-setup.html', actions: [], error: undefined });
    const requests: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, method: init?.method });
      if (url.endsWith('/projects/hls-property-care')) return Response.json({ name: 'projects/12345', projectId: 'hls-property-care', state: 'ACTIVE' });
      if (url.includes('/services/storage.googleapis.com')) return Response.json({ name: 'projects/12345/services/storage.googleapis.com', parent: 'projects/12345', config: { name: 'storage.googleapis.com' }, state: 'ENABLED' });
      if (url.endsWith(':getIamPolicy')) return Response.json({ version: 1, etag: 'observed', bindings: converged ? [{ role: 'roles/storage.viewer', members: [`serviceAccount:${DEPLOY_SERVICE_ACCOUNT_EMAIL}`] }] : [] });
      throw new Error(`Unexpected request ${url}`);
    }));
    const project = seedProject();
    const result = await runCloudPrepare({ project, provider: 'cloudrun', gcsAccess: 'inspect', adminAccessToken: 'private-admin-token', authorization: { mode: 'explicit_confirm' } });
    expect(result.success).toBe(converged);
    expect(requests.filter(({ method, url }) => method && method !== 'GET' && !url.endsWith(':getIamPolicy'))).toEqual([]);
    expect(Boolean(new ProjectRepository().findById(project.id)?.policies.cloudPreparation)).toBe(converged);
  });

  it('preserves the environment, native project, and region when retrying authorization', async () => {
    const project = seedProject();
    const projectId = 'app-production';
    const result = await runCloudPrepare({ project, provider: 'cloudrun', environmentProjectId: projectId, environmentName: 'production',
      region: 'us-west1', deployServiceAccountEmail: `app-deploy@${projectId}.iam.gserviceaccount.com`,
      defaultAdminAccessTokenProvider: async () => { throw new Error('Google authorization failed'); } });
    expect(result).toMatchObject({ success: false, adminCredentialSetup: {
      retryCall: { environment: 'production', gcpProjectId: projectId, region: 'us-west1' },
      credentialExample: expect.stringContaining('environment="production"'),
    } });
  });

  it('records confirmed permission grants only for the selected project', async () => {
    const projects = new ProjectRepository();
    const project = seedProject();
    const legacy = { version: 'legacy', preparedAt: '2025-01-01', gcpProjectId: 'hls-property-care' };
    projects.update(project.id, { policies: { cloudPreparation: { cloudrun: legacy } } });
    const dedicatedId = 'app-production';
    const email = `app-deploy@${dedicatedId}.iam.gserviceaccount.com`;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/projects/app-production')) return Response.json({ name: 'projects/12345', projectId: dedicatedId, state: 'ACTIVE' });
      if (url.includes('/services/storage.googleapis.com')) return Response.json({ name: 'projects/12345/services/storage.googleapis.com', parent: 'projects/12345', config: { name: 'storage.googleapis.com' }, state: 'ENABLED' });
      if (url.endsWith('/projects/app-production:getIamPolicy')) return Response.json({ bindings: [{ role: 'roles/storage.viewer', members: [`serviceAccount:${email}`] }] });
      throw new Error(`Unexpected request ${url}`);
    }));
    const result = await runCloudPrepare({ project, provider: 'cloudrun', environmentProjectId: dedicatedId,
      gcpProjectId: dedicatedId, deployServiceAccountEmail: email, authorization: { mode: 'explicit_confirm' }, gcsAccess: 'inspect', adminAccessToken: 'test-token' });
    expect(result.success, String(result.error)).toBe(true);
    const updated = projects.findById(project.id)!;
    expect(getCloudPreparation(updated, 'cloudrun')).toMatchObject(legacy);
    expect(getCloudPreparation(updated, 'cloudrun', dedicatedId)).toMatchObject({ gcpProjectId: dedicatedId, requiredRoles: ['roles/storage.viewer'] });
    expect(getCloudPreparation(updated, 'cloudrun', 'app-staging')).toBeNull();
  });

  it('refuses to remove grants that are not owned by project setup state', async () => {
    const project = seedProject();
    const result = await runCloudPrepare({ project, provider: 'cloudrun', queueAccess: 'remove', adminAccessToken: 'private-admin-token' });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('not owned') });
    expect(setup).not.toHaveBeenCalled();
  });

  const assessmentRuntime = 'runtime@sample-portal.iam.gserviceaccount.com';
  const assessmentDeploy = 'deploy@sample-portal.iam.gserviceaccount.com';
  function assessmentProject(runtime = true) {
    const project = new ProjectRepository().create({ name: 'sample-portal', defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'https://github.com/example/portal' });
    const connections = new ConnectionRepository();
    const connection = connections.create({ provider: 'cloudrun', scope: 'example/portal#gcp:sample-portal',
      credentialsEncrypted: getSecretStore().encryptObject({
        projectId: project.name, client_email: assessmentDeploy,
        ...(runtime && { runtimeServiceAccountEmail: assessmentRuntime }),
      }) });
    connections.updateStatus(connection.id, 'verified');
    return project;
  }

  it('previews only the assessment role for the saved runtime and requires the approved plan', async () => {
    const project = assessmentProject();
    const input = { project, provider: 'cloudrun', environmentName: 'live', environmentProjectId: project.name, recaptchaAccess: 'assessments' as const };
    for (const other of [
      { authorization: { mode: 'explicit_confirm' as const } },
      { authorization: { mode: 'explicit_confirm' as const, planId: 'unapproved' } },
      { environmentProjectId: undefined }, { deployServiceAccountEmail: assessmentDeploy },
      { runtimeServiceAccountEmail: assessmentRuntime }, { queueAccess: 'lifecycle' as const },
      { vertexAiAccess: 'user' as const }]) {
      expect(await runCloudPrepare({ ...input, ...other })).toMatchObject({ success: false });
    }
    expect(setup).not.toHaveBeenCalled();
    const preview = await runCloudPrepare(input);
    expect(preview).toMatchObject({ success: true, plan: {
      recaptchaAccess: 'assessments', runtimeMember: 'serviceAccount:' + assessmentRuntime,
      grantRoles: [], revokeRoles: [], runtimeGrantRoles: ['roles/recaptchaenterprise.agent'],
      runtimeRevokeRoles: [], enableApis: [], runtimeServiceAccountGrantRoles: [],
    } });
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ authorization: { mode: 'preview' }, authorizationPolicy: 'browser_only',
      contribution: expect.objectContaining({ id: 'prepare-recaptcha-assessments' }) }));
  });

  it('rejects an assessment grant when the runtime was changed or replaced', async () => {
    const project = assessmentProject();
    const input = { project, provider: 'cloudrun', environmentName: 'live', environmentProjectId: project.name, recaptchaAccess: 'assessments' as const };
    const operator = { deployment: { email: assessmentDeploy, id: '100001' },
      runtime: { email: assessmentRuntime, id: '100002' } };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ projectId: project.name, email: assessmentRuntime,
      name: 'projects/' + project.name + '/serviceAccounts/' + assessmentRuntime, uniqueId: '999999' })));
    for (const email of ['another@' + project.name + '.iam.gserviceaccount.com', assessmentRuntime]) {
      const result = await runCloudPrepare({ ...input, recaptchaOperator: { ...operator, runtime: { ...operator.runtime, email } } });
      expect(result.success).toBe(false);
    }
    expect(setup).not.toHaveBeenCalled();
  });

  it('reports only verified assessment access and never reports a working form', async () => {
    const project = assessmentProject();
    const input = { project, provider: 'cloudrun', environmentName: 'live', environmentProjectId: project.name,
      recaptchaAccess: 'assessments' as const, authorization: { mode: 'browser_approval' as const, planId: 'saved-setup' }, adminAuth: 'default' as const };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith(':getIamPolicy')) return Response.json({ etag: 'project', version: 1,
        bindings: [{ role: 'roles/recaptchaenterprise.agent', members: ['serviceAccount:' + assessmentRuntime] }] });
      throw new Error('Unexpected request');
    }));
    const result = await runCloudPrepare(input);
    expect(result).toMatchObject({ success: true, message: expect.stringContaining('No form was tested') });
    expect(result.nextSteps).toEqual([expect.stringContaining('Keep')]);
  });

  it('does not grant the deployment identity reCAPTCHA access when an app has no runtime identity', async () => {
    const project = assessmentProject(false);
    expect(await runCloudPrepare({ project, provider: 'cloudrun', environmentName: 'live',
      environmentProjectId: project.name, recaptchaAccess: 'assessments' }))
      .toMatchObject({ success: false, error: expect.stringContaining('runtime identity') });
    expect(setup).not.toHaveBeenCalled();
  });

  it('refuses combining vertexAiAccess with queueAccess and previews vertexAiAccess under prepare-vertex-ai', async () => {
    const withRuntime = seedProject(RUNTIME_SERVICE_ACCOUNT_EMAIL);
    const combined = await runCloudPrepare({
      project: withRuntime,
      provider: 'cloudrun',
      queueAccess: 'lifecycle',
      vertexAiAccess: 'user',
    });
    expect(combined).toMatchObject({ success: false, error: expect.stringContaining('separate setup operation') });
    expect(setup).not.toHaveBeenCalled();

    const okPreview = await runCloudPrepare({
      project: withRuntime,
      provider: 'cloudrun',
      vertexAiAccess: 'user',
    });
    expect(okPreview.success).toBe(true);
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({
      contribution: expect.objectContaining({ id: 'prepare-vertex-ai' }),
    }));
  });

  it('refuses vertexAiAccess when the GCP connection has no separate runtime identity', async () => {
    const withoutRuntime = seedProject(undefined);
    const missingRuntime = await runCloudPrepare({
      project: withoutRuntime,
      provider: 'cloudrun',
      vertexAiAccess: 'user',
    });
    expect(missingRuntime).toMatchObject({ success: false, error: expect.stringContaining('separate Cloud Run runtime identity') });
    expect(setup).not.toHaveBeenCalled();
  });

});
