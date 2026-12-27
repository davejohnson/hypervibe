import fs from 'fs';
import os from 'os';
import path from 'path';
import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bootstrap from '../gcp-bootstrap.service.js';
import * as reviewService from '../../../application/local-review-service.js';
import { CommandRegistry } from '../../../application/commands.js';
import { createCommandContext } from '../../../application/context.js';
import { registerConnectionsTools } from '../../../tools/connections.tools.js';
import { registerHvDevxTools } from '../../../tools/hv-devx.tools.js';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { AuditRepository } from '../../../adapters/db/repositories/audit.repository.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { getSecretStore, SecretStore } from '../../../adapters/secrets/secret-store.js';
import { LocalReviewCatalog } from '../../../adapters/storage/local-review-catalog.js';
import { configurationDigest, engineStatePaths, fileDigest } from '../../../adapters/engine/opentofu/workspace.js';
import { parseEnginePlan, translateEnginePlan } from '../../../adapters/engine/opentofu/plan-mapping.js';
import { getGcpProjectSetupContribution } from '../gcp-project-setup.service.js';
import type { OpenTofuEngine } from '../../../adapters/engine/opentofu/engine.js';
import { buildGcpBootstrapConfiguration, withGcpProjectDisplayName, executeGcpProjectSetup, gcpSetupBackend } from '../../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import '../../../adapters/providers/gcp/cloudrun.adapter.js';
import '../../../adapters/providers/gcp/cloudsql.adapter.js';
import {
  GcpBootstrapClient,
  GcpBootstrapKeyCleanupRequiredError,
} from '../../../adapters/providers/gcp/gcp-bootstrap.client.js';
import type {
  GcpBillingAccount,
  GcpBootstrapProject,
  GcpProjectBillingInfo,
  GcpServiceAccount,
} from '../../../adapters/providers/gcp/gcp-bootstrap.client.js';
import {
  GCP_BOOTSTRAP_ACCOUNT_ID,
  GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID,
  gcpBootstrapRuntimeServiceAccountEmail,
  gcpBootstrapServiceAccountEmail,
  runGcpBootstrap,
  type GcpBootstrapClientPort as RuntimeBootstrapPort,
  type GcpBootstrapDependencies,
} from '../gcp-bootstrap.service.js';

const SCOPE = 'davejohnson/hypervibe';
const GCP_PROJECT_ID = 'hypervibe';
const SERVICE_ACCOUNT_EMAIL = gcpBootstrapServiceAccountEmail(GCP_PROJECT_ID);
const RUNTIME_SERVICE_ACCOUNT_EMAIL = gcpBootstrapRuntimeServiceAccountEmail(GCP_PROJECT_ID);
const BILLING_ACCOUNT = 'billingAccounts/ABCDEF-123456-789ABC';
vi.mock('../gcp-project-setup.service.js', () => ({
  withGcpProjectDisplayName: (...args: Parameters<typeof withGcpProjectDisplayName>) => withGcpProjectDisplayName(...args),
  getGcpProjectSetupContribution: vi.fn((_local: string, projectId: string) => buildGcpBootstrapConfiguration({ projectId, displayName: 'Hypervibe',
    billingAccountName: BILLING_ACCOUNT, deployServiceAccountEmail: gcpBootstrapServiceAccountEmail(projectId), runtimeServiceAccountEmail: gcpBootstrapRuntimeServiceAccountEmail(projectId) })),
  runGcpProjectSetup: vi.fn(async () => ({ success: true, mode: 'confirm' as const, planId: 'saved-setup', actions: [] })),
}));

const ADMIN_TOKEN = 'bootstrap-admin-token';
const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nbootstrap-private-key\n-----END PRIVATE KEY-----\n';
const KEY_NAME = `projects/${GCP_PROJECT_ID}/serviceAccounts/`
  + `${SERVICE_ACCOUNT_EMAIL}/keys/key-123`;

const observedProject: GcpBootstrapProject = {
  name: 'projects/123456789',
  projectId: GCP_PROJECT_ID,
  state: 'ACTIVE',
  displayName: 'Hypervibe',
};

const openBillingAccount: GcpBillingAccount = {
  name: BILLING_ACCOUNT,
  open: true,
  displayName: 'Primary billing',
};

const linkedBilling: GcpProjectBillingInfo = {
  name: `projects/${GCP_PROJECT_ID}/billingInfo`,
  projectId: GCP_PROJECT_ID,
  billingAccountName: BILLING_ACCOUNT,
  billingEnabled: true,
};

const serviceAccount: GcpServiceAccount = {
  name: `projects/${GCP_PROJECT_ID}/serviceAccounts/`
    + SERVICE_ACCOUNT_EMAIL,
  projectId: GCP_PROJECT_ID,
  uniqueId: '123456789012345678901',
  email: SERVICE_ACCOUNT_EMAIL,
  displayName: 'Hypervibe deploy',
};

const runtimeServiceAccount: GcpServiceAccount = {
  name: `projects/${GCP_PROJECT_ID}/serviceAccounts/`
    + RUNTIME_SERVICE_ACCOUNT_EMAIL,
  projectId: GCP_PROJECT_ID,
  uniqueId: '223456789012345678901',
  email: RUNTIME_SERVICE_ACCOUNT_EMAIL,
  displayName: 'Hypervibe runtime',
};

function serviceAccountJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'service_account',
    project_id: GCP_PROJECT_ID,
    private_key_id: 'key-123',
    private_key: PRIVATE_KEY,
    client_email: SERVICE_ACCOUNT_EMAIL,
    token_uri: 'https://oauth2.googleapis.com/token',
    ...overrides,
  });
}

// Retired write spies prove the orchestration cannot fall back to the old client.
type GcpBootstrapClientPort = RuntimeBootstrapPort & {
  createProject: (input?: unknown) => Promise<{ name: string }>;
  waitForProjectOperation: (name?: string) => Promise<typeof observedProject>;
  updateProjectBillingInfo: (projectId?: string, billing?: string) => Promise<typeof linkedBilling>;
  enableService: (projectId?: string, api?: string) => Promise<'enabled' | 'already_enabled'>;
  createServiceAccount: (input: { projectId: string; accountId: string }) => Promise<typeof serviceAccount>;
};

function makeClient(overrides: Partial<GcpBootstrapClientPort> = {}): GcpBootstrapClientPort {
  return {
    getProject: vi.fn(async () => observedProject),
    createProject: vi.fn(async () => ({ name: 'operations/create-project' })),
    waitForProjectOperation: vi.fn(async () => observedProject),
    listOpenBillingAccounts: vi.fn(async () => [openBillingAccount]),
    getProjectBillingInfo: vi.fn(async () => linkedBilling),
    updateProjectBillingInfo: vi.fn(async () => linkedBilling),
    getServiceState: vi.fn(async () => 'ENABLED' as const),
    enableService: vi.fn(async () => 'enabled' as const),
    getServiceAccount: vi.fn(async (_projectId, accountId) => accountId === GCP_BOOTSTRAP_ACCOUNT_ID
      ? serviceAccount
      : runtimeServiceAccount),
    createServiceAccount: vi.fn(async (input) => input.accountId === GCP_BOOTSTRAP_ACCOUNT_ID
      ? serviceAccount
      : runtimeServiceAccount),
    createServiceAccountKey: vi.fn(async () => ({
      name: KEY_NAME,
      privateKeyData: Buffer.from(serviceAccountJson()).toString('base64'),
    })),
    getServiceAccountKey: vi.fn(async () => ({ name: KEY_NAME })),
    deleteServiceAccountKey: vi.fn(async () => true),
    ...overrides,
  };
}

function makeDependencies(
  client: RuntimeBootstrapPort,
  overrides: Partial<GcpBootstrapDependencies> = {}
): GcpBootstrapDependencies {
  return {
    getDefaultAdminAccessToken: vi.fn(async () => ADMIN_TOKEN),
    createClient: vi.fn(() => client),
    prepareCloud: vi.fn(async () => ({ success: true })),
    setupProject: vi.fn(async () => ({ success: true, mode: 'confirm' as const, planId: 'saved-setup', htmlPath: '/reports/saved-setup.html', actions: [] })),
    verifyPreparation: vi.fn(async () => {}),
    sleep: vi.fn(async (_milliseconds: number) => {}),
    verifyProvider: vi.fn(async (_provider, credentials) => ({
      success: true,
      email: SERVICE_ACCOUNT_EMAIL,
      validatedCredentials: credentials,
    })),
    ...overrides,
  };
}

describe('runGcpBootstrap', () => {
  let tempDir: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-gcp-bootstrap-'));
    previousDataDir = process.env.HYPERVIBE_DATA_DIR;
    process.env.HYPERVIBE_DATA_DIR = tempDir;
    SecretStore.resetInstance();
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    SecretStore.resetInstance();
    SqliteAdapter.resetInstance();
    if (previousDataDir === undefined) delete process.env.HYPERVIBE_DATA_DIR;
    else process.env.HYPERVIBE_DATA_DIR = previousDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedProject(remote = 'git@github.com:davejohnson/hypervibe.git') {
    return new ProjectRepository().create({
      name: 'hypervibe-cli',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: remote,
    });
  }

  it('derives a stable valid preview name without mutating provider state', async () => {
    const client = makeClient({ getProject: vi.fn(async () => null) });
    const dependencies = makeDependencies(client);
    const project = seedProject();
    const first = await runGcpBootstrap({ project }, dependencies);
    const second = await runGcpBootstrap({ project }, dependencies);
    expect(first.success).toBe(true);
    expect((first.target as { projectId: string }).projectId).toMatch(/^hv-hypervibe-cli-[a-f0-9]{8}$/);
    expect(second.target).toEqual(first.target);
    expect(client.createProject).not.toHaveBeenCalled();
    expect(client.updateProjectBillingInfo).not.toHaveBeenCalled();
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
    expect(dependencies.prepareCloud).not.toHaveBeenCalled();
  });

  it.each([
    ['new project', null, undefined, 'Field Notes'],
    ['legacy project on upgrade', observedProject, undefined, 'Hypervibe'],
    ['operator name on upgrade', { ...observedProject, displayName: 'Finance Production' }, undefined, 'Finance Production'],
    ['requested rename', observedProject, 'Field Notes Production', 'Field Notes Production'],
  ] as const)('plans the Google display name and keeps the immutable ID for a %s', async (_case, existing, requested, expected) => {
    const project = { ...seedProject(), name: 'Field Notes' };
    const client = makeClient({ getProject: vi.fn(async () => existing) });
    const dependencies = makeDependencies(client);
    const preview = await runGcpBootstrap({ project, gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT,
      ...(requested && { gcpProjectDisplayName: requested }) }, dependencies);
    expect(preview.success).toBe(true);
    const input = vi.mocked(dependencies.setupProject).mock.lastCall![0];
    expect(input.contribution.configuration.files['bootstrap.tf.json']).toMatchObject({
      resource: { google_project: { hypervibe: { name: expected, project_id: GCP_PROJECT_ID, deletion_policy: 'PREVENT' } } },
    });
    expect(preview.target).toMatchObject({ projectId: GCP_PROJECT_ID, displayName: expected });
    expect(input.authorization).toEqual({ mode: 'preview' });
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
  });

  it('attaches the sole active GCP organization and requested initial display name when creating a new project', async () => {
    const project = { ...seedProject(), name: 'hls-property-care' };
    const org = { name: 'organizations/95406390600', orgId: '95406390600', displayName: 'landseaproperty.com' };
    const client = makeClient({
      getProject: vi.fn(async () => null),
      listActiveOrganizations: vi.fn(async () => [org]),
    });
    const dependencies = makeDependencies(client);
    const preview = await runGcpBootstrap({
      project, gcpProjectId: 'lspc-staging', billingAccountName: BILLING_ACCOUNT, gcpProjectDisplayName: 'LSPC Staging',
    }, dependencies);
    expect(preview.success).toBe(true);
    const input = vi.mocked(dependencies.setupProject).mock.lastCall![0];
    expect(input.contribution.configuration.files['bootstrap.tf.json']).toMatchObject({
      resource: {
        google_project: {
          hypervibe: {
            project_id: 'lspc-staging',
            name: 'LSPC Staging',
            org_id: '95406390600',
            deletion_policy: 'PREVENT',
          },
        },
      },
    });
    expect(preview.target).toMatchObject({
      projectId: 'lspc-staging',
      displayName: 'LSPC Staging',
      organization: org,
    });
    expect(preview.activeOrganizations).toEqual([org]);
  });

  it('requires an explicit gcpOrganizationId when multiple active GCP organizations exist for a new project', async () => {
    const project = seedProject();
    const orgs = [
      { name: 'organizations/11111111111', orgId: '11111111111', displayName: 'first.example' },
      { name: 'organizations/22222222222', orgId: '22222222222', displayName: 'second.example' },
    ];
    const client = makeClient({
      getProject: vi.fn(async () => null),
      listActiveOrganizations: vi.fn(async () => orgs),
    });
    const dependencies = makeDependencies(client);
    const blocked = await runGcpBootstrap({
      project, gcpProjectId: 'lspc-staging', billingAccountName: BILLING_ACCOUNT,
    }, dependencies);
    expect(blocked.success).toBe(false);
    expect(blocked.error).toMatch(/gcpOrganizationId|organization/i);

    const selected = await runGcpBootstrap({
      project, gcpProjectId: 'lspc-staging', billingAccountName: BILLING_ACCOUNT, gcpOrganizationId: '22222222222',
    }, dependencies);
    expect(selected.success).toBe(true);
    const input = vi.mocked(dependencies.setupProject).mock.lastCall![0];
    expect(input.contribution.configuration.files['bootstrap.tf.json']).toMatchObject({
      resource: { google_project: { hypervibe: { org_id: '22222222222' } } },
    });
  });

  it('preserves an existing GCP project organization parent in bootstrap configuration', async () => {
    const project = seedProject();
    const client = makeClient({
      getProject: vi.fn(async () => ({ ...observedProject, parent: 'organizations/95406390600' })),
    });
    const dependencies = makeDependencies(client);
    const preview = await runGcpBootstrap({
      project, gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT,
    }, dependencies);
    expect(preview.success).toBe(true);
    const input = vi.mocked(dependencies.setupProject).mock.lastCall![0];
    expect(input.contribution.configuration.files['bootstrap.tf.json']).toMatchObject({
      resource: { google_project: { hypervibe: { org_id: '95406390600' } } },
    });
  });

  it('shows the new name in the saved review and applies only that change without access to a deployment credential', async () => {
    const selection = { project: seedProject(), gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT, gcpProjectDisplayName: 'Field Notes Production' };
    const address = 'google_project.hypervibe';
    let liveProject = { ...observedProject };
    const client = makeClient({ getProject: vi.fn(async () => liveProject) });
    const setupPaths = engineStatePaths({ provider: 'gcp', projectId: selection.project.id, environmentId: GCP_PROJECT_ID, partition: 'project-shared' }, tempDir);
    fs.mkdirSync(setupPaths.root, { recursive: true });
    const retained = getGcpProjectSetupContribution(selection.project.id, GCP_PROJECT_ID, 'bootstrap');
    fs.writeFileSync(path.join(setupPaths.root, 'setup-manifest.json'), JSON.stringify({ contributions: { bootstrap: retained } }), { mode: 0o600 });
    let unrelatedChange = true;
    const plan = vi.fn<OpenTofuEngine['plan']>(async input => {
      const project = (input.configuration.files['bootstrap.tf.json'] as { resource: { google_project: { hypervibe: { project_id: string; name: string } } } }).resource.google_project.hypervibe;
      const before = { id: 'projects/' + GCP_PROJECT_ID, number: '123456789', project_id: GCP_PROJECT_ID, name: liveProject.displayName, billing_account: BILLING_ACCOUNT.split('/')[1], deletion_policy: 'PREVENT' };
      const change = { actions: ['update'], before, after: { ...before, project_id: project.project_id, name: project.name }, after_unknown: {} };
      const shown = { format_version: '1.2', resource_changes: [{ address, mode: 'managed', type: 'google_project', provider_name: 'registry.opentofu.org/hashicorp/google', name: 'hypervibe', change },
        ...(unrelatedChange ? [{ address: 'google_service_account.runtime', mode: 'managed', type: 'google_service_account', change: { actions: ['create'], before: null, after: {} } }] : [])] };
      if (input.verifyPlannedChanges && !input.verifyPlannedChanges(shown)) return { ok: false, stage: 'plan review', error: 'Unexpected native project rename plan.' };
      const planFile = path.join(setupPaths.plans, input.planId + '.tfplan');
      fs.writeFileSync(planFile, input.planId);
      fs.writeFileSync(path.join(setupPaths.plans, input.planId + '.config.json'), JSON.stringify(input.configuration));
      const segment = { id: 'opentofu:' + input.planId, engine: 'opentofu' as const, planDigest: fileDigest(planFile),
        configurationDigest: configurationDigest(input.configuration), engineVersion: '1.13.9', providerVersions: {} };
      return { ok: true, segmentId: segment.id, segment, planFile,
        ...translateEnginePlan({ provider: 'gcp', parsed: parseEnginePlan(JSON.stringify(shown)), configuration: input.configuration, segment }) };
    });
    const apply = vi.fn(async () => {
      liveProject = { ...observedProject, displayName: selection.gcpProjectDisplayName };
      return { outcomes: { [address]: 'succeeded' as const }, diagnostics: [] };
    });
    const dependencies = makeDependencies(client, { setupProject: input => executeGcpProjectSetup(gcpSetupBackend, { ...input, dataDir: tempDir }, { engine: { plan, apply } }) });
    expect((await runGcpBootstrap(selection, dependencies)).success).toBe(false);
    unrelatedChange = false;
    const preview = await runGcpBootstrap(selection, dependencies);
    expect(preview).toMatchObject({ success: true, actions: [{ type: 'update', diff: [{ field: 'google_project.name' }] }],
      confirmCall: { gcpProjectDisplayName: selection.gcpProjectDisplayName, gcpSetupPlanId: preview.planId } });
    expect(fs.readFileSync(preview.htmlPath as string, 'utf8')).toContain('Field Notes Production');
    for (const change of [
      { authorization: { mode: 'explicit_confirm' as const } },
      { authorization: { mode: 'explicit_confirm' as const, planId: 'stale-plan' } },
      { authorization: { mode: 'explicit_confirm' as const, planId: preview.planId as string }, gcpProjectDisplayName: 'Something Else' },
    ]) {
      expect((await runGcpBootstrap({ ...selection, ...change }, dependencies)).success).toBe(false);
    }
    liveProject = { ...observedProject, displayName: 'Operator Changed Name' };
    expect((await runGcpBootstrap({ ...selection, authorization: { mode: 'explicit_confirm', planId: preview.planId as string } }, dependencies)).success).toBe(false);
    liveProject = { ...observedProject };
    const browser = { ...selection, authorization: { mode: 'browser_approval' as const, planId: preview.planId as string } };
    expect((await runGcpBootstrap(browser, dependencies)).success).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    const catalog = new LocalReviewCatalog(tempDir);
    const artifact = catalog.get(preview.planId as string)!;
    expect(artifact.report?.setupPurpose).toBe('google-project-rename');
    expect(artifact.report?.bootstrapConnection).toBeUndefined();
    const runBootstrap = bootstrap.runGcpBootstrap;
    vi.spyOn(bootstrap, 'runGcpBootstrap').mockImplementation(input => runBootstrap(input, dependencies));
    vi.spyOn(reviewService, 'currentLocalReviewOrigin').mockResolvedValue('http://127.0.0.1:47832/v/test-profile');
    const ctx = createCommandContext();
    const commands = new CommandRegistry();
    registerConnectionsTools(commands, ctx);
    registerHvDevxTools(commands, ctx);
    const call = { action: 'bootstrap', provider: 'cloudrun', adminAuth: 'default', ...selection, project: selection.project.name };
    const reviewed = await commands.execute('hv_connections', call);
    const { planId, waitForApproval: wait } = reviewed.data as { planId: string; waitForApproval: { planId: string; reviewDigest: string } };
    expect(reviewed).toMatchObject({ ok: true, data: { waitForApproval: { planId, reviewDigest: catalog.get(planId)!.approval!.digest } }, agentInstruction: {
      action: 'continue', message: expect.stringContaining('omitting confirm and recoverProjectState') } });
    expect(await commands.execute('hv_review_wait', { ...wait, waitSeconds: 0 })).toMatchObject({ data: { status: 'pending' } });
    catalog.approve(wait.planId, wait.reviewDigest);
    expect(await commands.execute('hv_review_wait', wait)).toMatchObject({ data: { status: 'approved' } });
    expect(await commands.execute('hv_connections', { ...call, gcpSetupPlanId: wait.planId, gcpProjectDisplayName: 'Different intent' }))
      .toMatchObject({ ok: false });
    expect(apply).not.toHaveBeenCalled();
    expect(await commands.execute('hv_connections', { ...call, gcpSetupPlanId: wait.planId })).toMatchObject({
      ok: true, data: { target: { projectId: GCP_PROJECT_ID, displayName: selection.gcpProjectDisplayName } },
    });
    expect(catalog.get(wait.planId)?.status).toBe('Applied');
    expect(await commands.execute('hv_review_wait', wait)).toMatchObject({ data: { status: 'unavailable' }, agentInstruction: { action: 'stop_and_report' } });
    expect(apply).toHaveBeenCalledOnce();
    expect(new ConnectionRepository().findByProviderAndScope('cloudrun', SCOPE)).toBeNull();
    expect(client.getServiceAccountKey).not.toHaveBeenCalled();
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
  });

  it('requires an owned project, rejects a rename during billing recovery and verifies the result before storing access', async () => {
    const selection = { project: seedProject(), gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT, gcpProjectDisplayName: 'Field Notes' };
    const client = makeClient();
    const dependencies = makeDependencies(client);
    vi.mocked(getGcpProjectSetupContribution).mockReturnValueOnce(undefined);
    expect(await runGcpBootstrap(selection, dependencies)).toMatchObject({ success: false, error: expect.stringContaining('not owned') });
    vi.mocked(client.getProjectBillingInfo).mockResolvedValueOnce({ ...linkedBilling, billingEnabled: false, billingAccountName: '' });
    expect(await runGcpBootstrap(selection, dependencies)).toMatchObject({ success: false, error: expect.stringContaining('billing setup') });
    expect(dependencies.setupProject).not.toHaveBeenCalled();
    expect(await runGcpBootstrap({ ...selection, authorization: { mode: 'explicit_confirm', planId: 'approved-plan' } }, dependencies)).toMatchObject({
      success: false, error: expect.stringContaining('did not verify the planned project display name'),
    });
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
  });

  it.each([['A', GCP_PROJECT_ID], ['Café_Notes', 'Cafe Notes'], ['a'.repeat(45), 'a'.repeat(30)]])('derives a Google-compatible name from %s', async (name, displayName) => {
    const dependencies = makeDependencies(makeClient({ getProject: vi.fn(async () => null) }));
    const selection = { project: { ...seedProject(), name }, gcpProjectId: GCP_PROJECT_ID };
    expect(await runGcpBootstrap(selection, dependencies)).toMatchObject({ success: true, target: { displayName } });
    expect(await runGcpBootstrap({ ...selection, gcpProjectDisplayName: name }, dependencies)).toMatchObject({ success: false });
  });

  it('offers a scoped project repair using fresh Google identity and unlinked billing evidence', async () => {
    const selection = { project: seedProject(), environment: 'production', environmentProjectId: GCP_PROJECT_ID, gcpProjectId: GCP_PROJECT_ID,
      region: 'europe-west1', billingAccountName: BILLING_ACCOUNT };
    const unlinked = { ...linkedBilling, billingEnabled: false, billingAccountName: '' };
    const client = makeClient({ getProjectBillingInfo: vi.fn(async () => unlinked) });
    const token = 'repair-verified-project';
    const dependencies = makeDependencies(client);
    vi.mocked(dependencies.setupProject).mockResolvedValueOnce({ success: false, mode: 'preview', error: 'Protected project needs recovery.',
      projectRecovery: { token, projectId: GCP_PROJECT_ID, projectNumber: '123456789', previousPlanId: 'setup-prior' } });
    const result = await runGcpBootstrap(selection, dependencies);
    expect(result).toMatchObject({ success: false, projectRecovery: { recoverProjectState: token, previousPlanId: 'setup-prior',
      retryCall: { project: selection.project.name, environment: 'production', region: selection.region, billingAccountName: BILLING_ACCOUNT,
        gcpProjectId: GCP_PROJECT_ID, recoverProjectState: token, action: 'bootstrap', adminAuth: 'default' } } });
    const evidence = { projectId: GCP_PROJECT_ID, projectNumber: '123456789', scope: SCOPE + '#gcp:' + GCP_PROJECT_ID };
    expect(dependencies.setupProject).toHaveBeenCalledWith(expect.objectContaining({ observedUnlinkedProject: evidence, authorization: { mode: 'preview' } }));
    vi.mocked(dependencies.setupProject).mockResolvedValueOnce({ success: true, mode: 'preview', requiresPlanId: true, planId: 'setup-fresh', actions: [] });
    const preview = await runGcpBootstrap({ ...selection, recoverProjectState: token }, dependencies);
    expect(preview).toMatchObject({ success: true, mode: 'preview', requiresConfirmation: true, requiresPlanId: true, planId: 'setup-fresh',
      confirmCall: { project: selection.project.name, environment: 'production', region: selection.region, billingAccountName: BILLING_ACCOUNT,
        gcpProjectId: GCP_PROJECT_ID, gcpSetupPlanId: 'setup-fresh', confirm: true } });
    expect(dependencies.setupProject).toHaveBeenLastCalledWith(expect.objectContaining({ observedUnlinkedProject: evidence, recoverProjectState: token, authorization: { mode: 'preview' } }));
    expect(client.getProjectBillingInfo).toHaveBeenCalledTimes(2);
    expect(client.updateProjectBillingInfo).not.toHaveBeenCalled();
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
  });

  it('provides fresh linked billing evidence on preview and confirmation after an external billing change', async () => {
    const selection = { project: seedProject(), gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT };
    const dependencies = makeDependencies(makeClient());
    const observedLinkedProject = { scope: SCOPE, projectId: GCP_PROJECT_ID, projectNumber: '123456789', billingAccountName: BILLING_ACCOUNT };
    for (const update of [{}, { authorization: { mode: 'explicit_confirm' as const, planId: 'approved-setup' } }]) {
      await runGcpBootstrap({ ...selection, ...update }, dependencies);
      const call = vi.mocked(dependencies.setupProject).mock.lastCall![0];
      expect(call).toMatchObject({ observedLinkedProject });
      expect(call).not.toHaveProperty('observedUnlinkedProject');
    }
  });

  it('confirms the saved billing plan through the executor only with its exact ID and fresh matching Google identity', async () => {
    const address = 'google_project.hypervibe';
    const selection = { project: seedProject(), gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT };
    const unlinked = { ...linkedBilling, billingEnabled: false, billingAccountName: '' };
    let billing = unlinked;
    const client = makeClient({ getProjectBillingInfo: vi.fn(async () => billing) });
    const plan = vi.fn<OpenTofuEngine['plan']>(async input => {
      const before = { id: 'projects/' + GCP_PROJECT_ID, project_id: GCP_PROJECT_ID, number: '123456789', deletion_policy: 'PREVENT', billing_account: '' };
      const change = { actions: ['update'], before, after: { ...before, billing_account: BILLING_ACCOUNT.split('/')[1] }, after_unknown: {} };
      const accepted = input.verifyPlannedChanges?.({ resource_changes: [{ address, mode: 'managed', type: 'google_project', name: 'hypervibe',
        provider_name: 'registry.opentofu.org/hashicorp/google', change }] });
      if (!accepted) return { ok: false, stage: 'plan', error: 'Billing change did not match the preview.' };
      const segment = { id: input.planId, engine: 'opentofu' as const, planDigest: 'plan', configurationDigest: 'config', engineVersion: '1.13.9', providerVersions: {} };
      return { ok: true, segment, segmentId: input.planId, blockers: [], unmanagedDeletes: [], planFile: 'fixture.tfplan', actions: [{
        id: 'project-setup:' + address, type: 'update', verified: true, resource: { kind: 'project', provider: 'gcp', name: 'Project billing' },
        reason: 'Attach billing', diff: [{ field: 'google_project.billing_account' }], metadata: { engineSegment: { ...segment, addresses: [address] } },
      }] };
    });
    const apply = vi.fn(async () => {
      billing = linkedBilling;
      return { outcomes: { [address]: 'succeeded' as const }, diagnostics: [] };
    });
    const dependencies = makeDependencies(client, { setupProject: params => executeGcpProjectSetup(gcpSetupBackend, { ...params, dataDir: tempDir }, { engine: { plan, apply } }) });
    const preview = await runGcpBootstrap(selection, dependencies);
    expect(preview).toMatchObject({ success: true, requiresPlanId: true });
    for (const authorization of [
      { mode: 'explicit_confirm' as const },
      { mode: 'explicit_confirm' as const, planId: 'setup-before-repair' },
    ]) {
      expect((await runGcpBootstrap({ ...selection, authorization }, dependencies)).success).toBe(false);
    }
    const approved = { ...selection, authorization: { mode: 'explicit_confirm' as const, planId: preview.confirmCall!.gcpSetupPlanId as string } };
    vi.mocked(client.getProject).mockResolvedValueOnce({ ...observedProject, name: 'projects/999' });
    expect((await runGcpBootstrap(approved, dependencies)).success).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(await runGcpBootstrap(approved, dependencies)).toMatchObject({ success: true });
    expect(apply).toHaveBeenCalledOnce();
  });

  it.each([
    ['existing billing', observedProject, linkedBilling],
    ['disabled but still assigned', observedProject, { ...linkedBilling, billingEnabled: false }],
    ['invalid project number', { ...observedProject, name: 'projects/0' }, { ...linkedBilling, billingEnabled: false, billingAccountName: '' }],
    ['unknown project', null, null],
    ['unknown billing', observedProject, null],
  ] as const)('blocks local project repair for %s', async (_reason, project, billing) => {
    const client = makeClient({ getProject: vi.fn(async () => project), getProjectBillingInfo: vi.fn(async () => billing) });
    const dependencies = makeDependencies(client);
    const result = await runGcpBootstrap({ project: seedProject(), gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT,
      recoverProjectState: 'repair-verified-project' }, dependencies);
    expect(result.success).toBe(false);
    expect(dependencies.setupProject).not.toHaveBeenCalled();
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
  });

  it.each([true, false])('reports a project as active after a failed apply only if a new Google read confirms it (%s)', async active => {
    const getProject = vi.fn<GcpBootstrapClientPort['getProject']>().mockResolvedValueOnce(null)
      .mockResolvedValueOnce(active ? observedProject : null);
    const client = makeClient({ getProject });
    const dependencies = makeDependencies(client);
    vi.mocked(dependencies.setupProject).mockResolvedValue({ success: false, mode: 'confirm', error: 'Billing quota exceeded' });
    const result = await runGcpBootstrap({ project: seedProject(), gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' } }, dependencies);
    expect(result).toMatchObject({ success: false, error: 'Billing quota exceeded', partialProgress: { project: active ? 'observed-active' : 'not-started' } });
    expect(client.getProject).toHaveBeenCalledTimes(2);
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
  });

  it('requires the exact preview ID on confirmation before accessing Google', async () => {
    const dependencies = makeDependencies(makeClient());
    const result = await runGcpBootstrap({ project: seedProject(), authorization: { mode: 'explicit_confirm' } }, dependencies);
    expect(result.success).toBe(false);
    expect(dependencies.getDefaultAdminAccessToken).not.toHaveBeenCalled();
  });

  it('previews and confirms a dedicated production project while preserving both repository staging connections', async () => {
    const project = seedProject();
    const connections = new ConnectionRepository();
    const providers = ['cloudrun', 'cloudsql'];
    const staging = connections.upsertVerifiedBatch(providers.map(provider => ({
      provider, scope: SCOPE, credentialsEncrypted: getSecretStore().encryptObject({ projectId: 'staging-project' }),
    })));
    const dependencies = makeDependencies(makeClient());
    const selection = { project, environment: 'production', environmentProjectId: GCP_PROJECT_ID };
    const preview = await runGcpBootstrap(selection, dependencies);
    expect(preview).toMatchObject({ success: true, target: { projectId: GCP_PROJECT_ID } });

    const confirm = { ...selection, gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT, authorization: { mode: 'explicit_confirm' as const } };
    const result = await runGcpBootstrap(confirm, dependencies);
    expect(result).toMatchObject({ success: true, partialProgress: { credential: 'created' } });
    expect(providers.map(provider => connections.findByProviderAndScope(provider, SCOPE))).toEqual(staging);
    for (const provider of providers) {
      const dedicated = connections.findByProviderAndScope(provider, SCOPE + '#gcp:' + GCP_PROJECT_ID);
      expect(dedicated?.status).toBe('verified');
      expect(getSecretStore().decryptObject(dedicated!.credentialsEncrypted)).toMatchObject({ projectId: GCP_PROJECT_ID });
    }
    expect(dependencies.verifyPreparation).toHaveBeenCalledWith(project, ADMIN_TOKEN, GCP_PROJECT_ID,
      SERVICE_ACCOUNT_EMAIL, RUNTIME_SERVICE_ACCOUNT_EMAIL, undefined, GCP_PROJECT_ID);
    expect(dependencies.setupProject).toHaveBeenCalledWith(expect.objectContaining({
      authenticationScope: SCOPE + '#gcp:' + GCP_PROJECT_ID,
    }));
    const retry = await runGcpBootstrap(confirm, dependencies);
    expect(retry).toMatchObject({ success: true, partialProgress: { credential: 'reused' } });
    expect(connections.findAll()).toHaveLength(4);
  });

  it('rejects a requested project that differs from the selected environment before accessing Google', async () => {
    const dependencies = makeDependencies(makeClient());
    const result = await runGcpBootstrap({ project: seedProject(), environment: 'production', environmentProjectId: 'production-project',
      gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT, authorization: { mode: 'explicit_confirm' } }, dependencies);
    expect(result.success).toBe(false);
    expect(dependencies.getDefaultAdminAccessToken).not.toHaveBeenCalled();
    expect(new ConnectionRepository().findAll()).toHaveLength(0);
  });

  it('retains the environment and region when ADC recovery directs the user to restart discovery', async () => {
    const dependencies = makeDependencies(makeClient(), { getDefaultAdminAccessToken: vi.fn(async () => {
      throw new Error('Could not load the default credentials');
    }) });
    const result = await runGcpBootstrap({ project: seedProject(), environment: 'production', region: 'europe-west1',
      environmentProjectId: GCP_PROJECT_ID }, dependencies);
    expect(result.recovery).toMatchObject({
      retryCall: { environment: 'production', gcpProjectId: GCP_PROJECT_ID, region: 'europe-west1' },
      retryCommand: expect.stringContaining('environment="production"'),
    });
  });

  it.each(['matching', 'conflicting', 'global'] as const)(
    'resolves only matching verified repository connections: %s', async (scenario) => {
      new ConnectionRepository().upsertVerifiedBatch([
        { provider: 'cloudrun', scope: scenario === 'global' ? null : SCOPE,
          credentialsEncrypted: getSecretStore().encryptObject({ projectId: GCP_PROJECT_ID, credentials: serviceAccountJson() }) },
        ...(scenario === 'conflicting' ? [{ provider: 'cloudsql' as const, scope: SCOPE,
          credentialsEncrypted: getSecretStore().encryptObject({ projectId: 'another-project' }) }] : []),
      ]);
      const client = makeClient({ getProject: vi.fn(async () => null) });
      const dependencies = makeDependencies(client);
      const result = await runGcpBootstrap({ project: seedProject() }, dependencies);
      if (scenario === 'conflicting') {
        expect(result.success).toBe(false);
        expect(dependencies.getDefaultAdminAccessToken).not.toHaveBeenCalled();
      } else {
        expect(result.success).toBe(true);
        expect((result.target as { projectId: string }).projectId).toEqual(scenario === 'matching' ? GCP_PROJECT_ID : expect.stringMatching(/^hv-hypervibe-cli-/));
      }
      expect(client.createProject).not.toHaveBeenCalled();
    }
  );

  it.each(['unverified', 'unreadable'] as const)('blocks %s scoped access before Google access', async (state) => {
    const repository = new ConnectionRepository();
    const connection = repository.create({
      provider: 'cloudrun', scope: SCOPE,
      credentialsEncrypted: state === 'unreadable' ? 'invalid-encrypted-value' : getSecretStore().encryptObject({ projectId: GCP_PROJECT_ID }),
    });
    if (state === 'unreadable') repository.updateStatus(connection.id, 'verified');
    const dependencies = makeDependencies(makeClient());
    const result = await runGcpBootstrap({ project: seedProject() }, dependencies);
    expect(result.success).toBe(false);
    expect(dependencies.getDefaultAdminAccessToken).not.toHaveBeenCalled();
  });

  it('uses ADC for an exact read-only preview and exposes no credential material', async () => {
    const client = makeClient();
    const dependencies = makeDependencies(client);
    const project = seedProject();

    const result = await runGcpBootstrap({ project, gcpProjectId: GCP_PROJECT_ID }, dependencies);

    expect(dependencies.getDefaultAdminAccessToken).toHaveBeenCalledOnce();
    expect(dependencies.createClient).toHaveBeenCalledWith(ADMIN_TOKEN);
    expect(client.getProject).toHaveBeenCalledWith(GCP_PROJECT_ID);
    expect(client.listOpenBillingAccounts).toHaveBeenCalledOnce();
    expect(client.getProjectBillingInfo).toHaveBeenCalledWith(GCP_PROJECT_ID);
    expect(client.getServiceState).toHaveBeenCalledWith(
      GCP_PROJECT_ID,
      'iam.googleapis.com'
    );
    expect(client.getServiceAccount).toHaveBeenCalledWith(
      GCP_PROJECT_ID,
      GCP_BOOTSTRAP_ACCOUNT_ID
    );
    expect(client.getServiceAccount).toHaveBeenCalledWith(
      GCP_PROJECT_ID,
      GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID
    );
    expect(client.createProject).not.toHaveBeenCalled();
    expect(client.updateProjectBillingInfo).not.toHaveBeenCalled();
    expect(client.enableService).not.toHaveBeenCalled();
    expect(client.createServiceAccount).not.toHaveBeenCalled();
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
    expect(dependencies.prepareCloud).not.toHaveBeenCalled();
    expect(dependencies.verifyProvider).not.toHaveBeenCalled();
    expect(new ConnectionRepository().findAll()).toEqual([]);
    expect(result).toMatchObject({
      success: true,
      mode: 'preview',
      scope: SCOPE,
      target: {
        projectId: GCP_PROJECT_ID,
        accountId: GCP_BOOTSTRAP_ACCOUNT_ID,
        serviceAccountEmail: SERVICE_ACCOUNT_EMAIL,
        runtimeAccountId: GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID,
        runtimeServiceAccountEmail: RUNTIME_SERVICE_ACCOUNT_EMAIL,
      },
      observed: {
        project: 'present',
        billing: 'linked',
        serviceAccount: 'present',
        runtimeServiceAccount: 'present',
        reusableCredential: false,
      },
      requiresConfirmation: true,
    });

    const audit = new AuditRepository().findByAction('gcp.bootstrap.previewed')[0];
    expect(audit?.details).toMatchObject({
      authenticationSource: 'application-default',
      scope: SCOPE,
      projectId: GCP_PROJECT_ID,
      outcome: 'previewed',
    });
    const serialized = JSON.stringify({ result, audit });
    expect(serialized).not.toContain(ADMIN_TOKEN);
    expect(serialized).not.toContain(PRIVATE_KEY);
  });

  it.each([false, true])('handles billing defaults through the real HTTP client without cloud writes (confirm=%s)', async (confirm) => {
    // Reconstructed from Cloud Billing v1 + ProtoJSON, not a live recording.
    // Only transport is mocked: closed accounts omit open and ordinary accounts
    // may explicitly return an empty masterBillingAccount.
    const closedAccount = 'billingAccounts/111111-222222-333333';
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      switch (String(input)) {
        case `https://cloudresourcemanager.googleapis.com/v3/projects/${GCP_PROJECT_ID}`:
          return Response.json(observedProject);
        case 'https://cloudbilling.googleapis.com/v1/billingAccounts?pageSize=100':
          return Response.json({ billingAccounts: [{ name: closedAccount }], nextPageToken: 'next' });
        case 'https://cloudbilling.googleapis.com/v1/billingAccounts?pageSize=100&pageToken=next':
          return Response.json({ billingAccounts: [{ ...openBillingAccount, masterBillingAccount: '' }] });
        case `https://cloudbilling.googleapis.com/v1/projects/${GCP_PROJECT_ID}/billingInfo`:
          return Response.json({ name: `projects/${GCP_PROJECT_ID}/billingInfo`, projectId: GCP_PROJECT_ID });
        case `https://serviceusage.googleapis.com/v1/projects/${GCP_PROJECT_ID}/services/iam.googleapis.com`:
          return Response.json({ name: `${observedProject.name}/services/iam.googleapis.com`,
            parent: observedProject.name, config: { name: 'iam.googleapis.com' }, state: 'DISABLED' });
        default:
          throw new Error('Unexpected request');
      }
    });
    const client = new GcpBootstrapClient({ accessToken: ADMIN_TOKEN, fetch: fetchMock,
      sleep: vi.fn(async () => undefined) });
    const dependencies = makeDependencies(client);
    const result = await runGcpBootstrap({
      project: seedProject(), gcpProjectId: GCP_PROJECT_ID,
      authorization: confirm ? { mode: 'explicit_confirm' } : { mode: 'preview' },
      ...(confirm ? { billingAccountName: closedAccount } : {}),
    }, dependencies);

    if (confirm) {
      expect(result).toMatchObject({ success: false,
        error: 'The selected billingAccountName is not an open billing account visible to Application Default Credentials.' });
    } else {
      expect(result).toMatchObject({ success: true, mode: 'preview', requiresConfirmation: true,
        observed: { billing: 'not-linked', billingAccountName: null },
        openBillingAccounts: [{ name: BILLING_ACCOUNT, displayName: 'Primary billing' }] });
    }
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(dependencies.prepareCloud).not.toHaveBeenCalled();
    expect(dependencies.verifyProvider).not.toHaveBeenCalled();
    expect(new ConnectionRepository().findAll()).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(ADMIN_TOKEN);
  });

  it('returns exact local ADC setup and Hypervibe preview recovery without credentials', async () => {
    const unavailableDetail = 'local-adc-provider-detail';
    const client = makeClient();
    const dependencies = makeDependencies(client, {
      getDefaultAdminAccessToken: vi.fn(async () => {
        throw new Error(`Could not load the default credentials: ${unavailableDetail}`);
      }),
    });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
    }, dependencies);

    expect(result).toMatchObject({
      success: false,
      mode: 'preview',
      error: expect.stringContaining(
        'then rerun the read-only Hypervibe bootstrap preview'
      ),
      recovery: {
        kind: 'application-default-credentials',
        recommendedSetupUrl:
          'https://cloud.google.com/docs/authentication/set-up-adc-local-dev-environment',
        commands: ['gcloud auth application-default login'],
        retryCall: {
          project: 'hypervibe-cli',
          provider: 'cloudrun',
          action: 'bootstrap',
          gcpProjectId: GCP_PROJECT_ID,
          adminAuth: 'default',
        },
        retryCommand: 'hv_connections project="hypervibe-cli" provider="cloudrun" '
          + 'action="bootstrap" gcpProjectId="hypervibe" adminAuth="default"',
      },
    });
    expect(dependencies.createClient).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(unavailableDetail);
    expect(JSON.stringify(result)).not.toContain(ADMIN_TOKEN);
    expect(JSON.stringify(result)).not.toContain(PRIVATE_KEY);
  });

  it('does not query project-scoped resources before an absent project is created', async () => {
    const client = makeClient({
      getProject: vi.fn(async () => null),
      getProjectBillingInfo: vi.fn(async () => {
        throw new Error('billing lookup must not run for an absent project');
      }),
      getServiceAccount: vi.fn(async () => {
        throw new Error('service account lookup must not run for an absent project');
      }),
    });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
    }, makeDependencies(client));

    expect(result).toMatchObject({
      success: true,
      mode: 'preview',
      observed: {
        project: 'absent',
        billing: 'not-linked',
        serviceAccount: 'absent',
        runtimeServiceAccount: 'absent',
      },
    });
    expect(client.getProjectBillingInfo).not.toHaveBeenCalled();
    expect(client.getServiceState).not.toHaveBeenCalled();
    expect(client.getServiceAccount).not.toHaveBeenCalled();
  });

  it('keeps service-account state unknown while the IAM API is disabled', async () => {
    const client = makeClient({
      getServiceState: vi.fn(async () => 'DISABLED' as const),
      getServiceAccount: vi.fn(async () => {
        throw new Error('IAM account lookup must not run while the API is disabled');
      }),
    });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
    }, makeDependencies(client));

    expect(result).toMatchObject({
      success: true,
      mode: 'preview',
      observed: {
        serviceAccount: 'unknown',
        runtimeServiceAccount: 'unknown',
      },
      plannedSteps: [
        'enable-iam-api',
        'link-selected-billing-account',
        'ensure-deploy-service-account',
        'ensure-runtime-service-account',
        'create-repository-credential',
        'prepare-cloud-run-and-cloud-sql-access',
        'verify-both-provider-connections',
        'store-both-repository-connections',
      ],
    });
    expect(client.getServiceAccount).not.toHaveBeenCalled();
  });

  it('treats missing billing observation for an existing project as unknown', async () => {
    const client = makeClient({
      getProjectBillingInfo: vi.fn(async () => null),
    });
    const dependencies = makeDependencies(client);

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
    }, dependencies);

    expect(result).toMatchObject({
      success: false,
      mode: 'preview',
      error: expect.stringContaining('could not verify'),
    });
    expect(client.createProject).not.toHaveBeenCalled();
    expect(client.updateProjectBillingInfo).not.toHaveBeenCalled();
  });

  it('derives the fixed deploy account email from another explicit GCP project', async () => {
    const otherProjectId = 'team-hypervibe-prod';
    const otherEmail = gcpBootstrapServiceAccountEmail(otherProjectId);
    const otherRuntimeEmail = gcpBootstrapRuntimeServiceAccountEmail(otherProjectId);
    const client = makeClient({
      getProject: vi.fn(async () => ({
        ...observedProject,
        projectId: otherProjectId,
      })),
      getProjectBillingInfo: vi.fn(async () => ({
        ...linkedBilling,
        projectId: otherProjectId,
        name: `projects/${otherProjectId}/billingInfo`,
      })),
      getServiceAccount: vi.fn(async (_projectId, accountId) => accountId === GCP_BOOTSTRAP_ACCOUNT_ID
        ? {
            ...serviceAccount,
            projectId: otherProjectId,
            email: otherEmail,
            name: `projects/${otherProjectId}/serviceAccounts/${otherEmail}`,
          }
        : {
            ...runtimeServiceAccount,
            projectId: otherProjectId,
            email: otherRuntimeEmail,
            name: `projects/${otherProjectId}/serviceAccounts/${otherRuntimeEmail}`,
          }),
    });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: otherProjectId,
    }, makeDependencies(client));

    expect(client.getProject).toHaveBeenCalledWith(otherProjectId);
    expect(client.getServiceAccount).toHaveBeenCalledWith(
      otherProjectId,
      GCP_BOOTSTRAP_ACCOUNT_ID
    );
    expect(client.getServiceAccount).toHaveBeenCalledWith(
      otherProjectId,
      GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID
    );
    expect(result).toMatchObject({
      success: true,
      target: {
        projectId: otherProjectId,
        accountId: GCP_BOOTSTRAP_ACCOUNT_ID,
        serviceAccountEmail: otherEmail,
        runtimeAccountId: GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID,
        runtimeServiceAccountEmail: otherRuntimeEmail,
      },
    });
  });

  it('requires an explicitly selected open billing account before confirmation', async () => {
    const client = makeClient();
    const dependencies = makeDependencies(client);
    const project = seedProject();

    const missing = await runGcpBootstrap({
      project,
      gcpProjectId: GCP_PROJECT_ID,
      authorization: { mode: 'explicit_confirm' },
    }, dependencies);

    expect(missing).toMatchObject({
      success: false,
      mode: 'confirm',
      error: expect.stringContaining('billingAccountName'),
      partialProgress: { connections: 'not-stored' },
    });
    expect(dependencies.getDefaultAdminAccessToken).not.toHaveBeenCalled();
    expect(client.createProject).not.toHaveBeenCalled();

    const closed = await runGcpBootstrap({
      project,
      gcpProjectId: GCP_PROJECT_ID,
      scope: SCOPE,
      billingAccountName: 'billingAccounts/CLOSED-123456-ABCDEF',
      authorization: { mode: 'explicit_confirm' },
    }, dependencies);

    expect(closed).toMatchObject({
      success: false,
      error: expect.stringContaining('open billing account'),
      partialProgress: { connections: 'not-stored' },
    });
    expect(client.createProject).not.toHaveBeenCalled();
  });

  it('rejects a disabled fixed identity before changing project billing', async () => {
    const updateProjectBillingInfo = vi.fn(async () => linkedBilling);
    const client = makeClient({
      getProjectBillingInfo: vi.fn(async () => ({
        ...linkedBilling,
        billingAccountName: 'billingAccounts/OTHER-123456-ABCDEF',
      })),
      updateProjectBillingInfo,
      getServiceAccount: vi.fn(async (_projectId, accountId) => (
        accountId === GCP_BOOTSTRAP_ACCOUNT_ID
          ? { ...serviceAccount, disabled: true }
          : runtimeServiceAccount
      )),
    });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, makeDependencies(client));

    expect(result).toMatchObject({
      success: false,
      partialProgress: { billing: 'not-started', connections: 'not-stored' },
    });
    expect(updateProjectBillingInfo).not.toHaveBeenCalled();
  });

  it('verifies exact identities after saved engine setup and never invokes bootstrap infrastructure writes', async () => {
    const client = makeClient();
    const dependencies = makeDependencies(client);
    const target = { project: seedProject(), gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT };
    for (const confirm of [false, true]) {
      const result = await runGcpBootstrap({ ...target, authorization: confirm ? { mode: 'explicit_confirm' } : { mode: 'preview' } }, dependencies);
      expect(result).toMatchObject({ success: true, planId: 'saved-setup', htmlPath: '/reports/saved-setup.html' });
    }
    expect(dependencies.setupProject).toHaveBeenCalledWith(expect.objectContaining({ authorization: { mode: 'explicit_confirm' },
      contribution: expect.objectContaining({ id: 'bootstrap' }) }));
    expect(client.enableService).not.toHaveBeenCalled();
    expect(client.updateProjectBillingInfo).not.toHaveBeenCalled();
    expect(client.createServiceAccount).not.toHaveBeenCalled();
  });

  it('rejects a scope that differs from the selected project repository before provider access', async () => {
    const client = makeClient();
    const dependencies = makeDependencies(client);

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      scope: 'davejohnson/another-hypervibe',
    }, dependencies);

    expect(result).toMatchObject({
      success: false,
      mode: 'preview',
      error: expect.stringContaining('does not match'),
    });
    expect(dependencies.getDefaultAdminAccessToken).not.toHaveBeenCalled();
    expect(dependencies.createClient).not.toHaveBeenCalled();
    expect(client.getProject).not.toHaveBeenCalled();
  });

  it('applies the saved project setup before minting credentials and storing both verified connections', async () => {
    const order: string[] = [];
    const client = makeClient({
      getProject: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ ...observedProject, displayName: 'hypervibe-cli' }),
      createServiceAccountKey: vi.fn(async () => { order.push('key'); return {
        name: KEY_NAME, privateKeyData: Buffer.from(serviceAccountJson()).toString('base64') }; }),
    });
    const dependencies = makeDependencies(client, {
      setupProject: vi.fn(async () => { order.push('saved-plan'); return { success: true, mode: 'confirm' as const, planId: 'exact-plan', actions: [] }; }),
      verifyPreparation: vi.fn(async () => { order.push('verify-infrastructure'); }),
      verifyProvider: vi.fn(async (provider, credentials) => { order.push(provider); return {
        success: true, email: SERVICE_ACCOUNT_EMAIL, validatedCredentials: credentials }; }),
    });
    const result = await runGcpBootstrap({ project: seedProject(), gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT, authorization: { mode: 'explicit_confirm' } }, dependencies);
    expect(result).toMatchObject({ success: true, partialProgress: { connections: 'stored', project: 'created' } });
    expect(order).toEqual(['saved-plan', 'verify-infrastructure', 'key', 'cloudrun', 'cloudsql']);
    expect(client.createProject).not.toHaveBeenCalled();
    expect(client.createServiceAccount).not.toHaveBeenCalled();
    expect(client.updateProjectBillingInfo).not.toHaveBeenCalled();
    expect(dependencies.prepareCloud).not.toHaveBeenCalled();
    expect(new ConnectionRepository().findAll()).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain(PRIVATE_KEY);
  });

  // Reconstructed OAuth responses from Google's error contract, through the real
  // registry/adapters and serialized token requests. Creation/setup remain test doubles.
  // https://docs.cloud.google.com/iam/docs/keys-create-delete#creating
  // https://developers.google.com/identity/protocols/oauth2/service-account#error-codes
  describe('new service account key propagation', () => {
    const { privateKey: key, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const json = serviceAccountJson({ private_key: key });
    const signatureFailure = { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' };
    const parameters = () => ({ project: seedProject(), gcpProjectId: GCP_PROJECT_ID, billingAccountName: BILLING_ACCOUNT, authorization: { mode: 'explicit_confirm' as const } });
    const transport = (fail: (attempt: number) => unknown | undefined, errorStatus = 400) => {
      let attempts = 0;
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          expect(init?.method).toBe('POST');
          const form = new URLSearchParams(String(init?.body));
          expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
          const [header, claims, signature] = form.get('assertion')!.split('.');
          expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toMatchObject({ alg: 'RS256' });
          expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
          expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({ iss: SERVICE_ACCOUNT_EMAIL, aud: url });
          const error = fail(++attempts);
          return error === undefined
            ? Response.json({ access_token: 'bootstrap-verification-token', expires_in: 3600 })
            : Response.json(error, { status: errorStatus });
        }
        if (url === `https://run.googleapis.com/v2/projects/${GCP_PROJECT_ID}/locations/us-central1/services?pageSize=1`) return Response.json({ services: [] });
        if (url === `https://sqladmin.googleapis.com/v1/projects/${GCP_PROJECT_ID}/instances?maxResults=1`) return Response.json({ items: [] });
        if (url === 'https://logging.googleapis.com/v2/entries:list') return Response.json({ entries: [] });
        throw new Error('Unexpected verification endpoint');
      });
    };
    const fresh = () => {
      const client = makeClient({ createServiceAccountKey: vi.fn(async () => ({ name: KEY_NAME, privateKeyData: Buffer.from(json).toString('base64') })) });
      const { verifyProvider: _verificationDouble, ...dependencies } = makeDependencies(client);
      return { client, dependencies };
    };

    it('retries only verification of one new key, then stores both exact verified connections', async () => {
      const fetch = transport(attempt => [1, 2, 4].includes(attempt) ? signatureFailure : undefined);
      const { client, dependencies } = fresh();
      const result = await runGcpBootstrap(parameters(), dependencies);
      expect(result).toMatchObject({ success: true, partialProgress: { credential: 'created', connections: 'stored', providerVerification: { cloudrun: 'verified', cloudsql: 'verified' } } });
      expect(vi.mocked(dependencies.sleep).mock.calls.map(call => call[0])).toEqual([2000, 4000, 8000]);
      expect(client.createServiceAccountKey).toHaveBeenCalledTimes(1);
      expect(client.deleteServiceAccountKey).not.toHaveBeenCalled();
      expect(dependencies.setupProject).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls.filter(([url]) => String(url) === 'https://oauth2.googleapis.com/token')).toHaveLength(5);
      const connections = new ConnectionRepository().findAll();
      expect(connections).toHaveLength(2);
      for (const connection of connections) expect(getSecretStore().decryptObject<{ credentials: string }>(connection.credentialsEncrypted).credentials).toBe(json);
      expect(JSON.stringify(result)).not.toContain(key);
    });

    it('exhausts one bounded wait budget, cleans up the exact new key and stores nothing', async () => {
      const fetch = transport(() => signatureFailure);
      const { client, dependencies } = fresh();
      const result = await runGcpBootstrap(parameters(), dependencies);
      expect(vi.mocked(dependencies.sleep).mock.calls.map(call => call[0])).toEqual([2000, 4000, 8000, 16000, 30000]);
      expect(fetch.mock.calls.filter(([url]) => String(url) === 'https://oauth2.googleapis.com/token')).toHaveLength(6);
      expect(client.createServiceAccountKey).toHaveBeenCalledTimes(1);
      expect(client.deleteServiceAccountKey).toHaveBeenCalledExactlyOnceWith(KEY_NAME);
      expect(new ConnectionRepository().findAll()).toEqual([]);
      expect(result).toMatchObject({ success: false, partialProgress: { credential: 'cleaned-up', connections: 'not-stored', providerVerification: { cloudrun: 'failed', cloudsql: 'not-started' } } });
      expect(result.error).toContain('Token exchange failed: 400');
      expect(result.error).toContain('Invalid JWT Signature.');
    });

    it('shares the retry budget across both consumers of the same new key', async () => {
      const fetch = transport(attempt => attempt === 4 ? undefined : signatureFailure);
      const { client, dependencies } = fresh();
      const result = await runGcpBootstrap(parameters(), dependencies);
      expect(vi.mocked(dependencies.sleep).mock.calls.map(call => call[0])).toEqual([2000, 4000, 8000, 16000, 30000]);
      expect(fetch.mock.calls.filter(([url]) => String(url) === 'https://oauth2.googleapis.com/token')).toHaveLength(7);
      expect(result).toMatchObject({ success: false, partialProgress: { providerVerification: { cloudrun: 'verified', cloudsql: 'failed' }, connections: 'not-stored' } });
      expect(client.deleteServiceAccountKey).toHaveBeenCalledExactlyOnceWith(KEY_NAME);
      expect(new ConnectionRepository().findAll()).toEqual([]);
    });

    it.each([
      { error: 'invalid_grant', error_description: 'Invalid JWT: Token must be a short-lived token and in a reasonable timeframe.' },
      { error: 'invalid_scope', error_description: 'Invalid OAuth scope or ID token audience provided.' },
      { error: 'disabled_client', error_description: 'The OAuth client was disabled.' },
      { error: 'permission_denied', error_description: 'Invalid JWT Signature.' },
      { error: 'invalid_grant' },
      'invalid_grant Invalid JWT Signature.',
    ])('does not retry a different token failure: %j', error => {
      transport(() => error);
      const { client, dependencies } = fresh();
      return runGcpBootstrap(parameters(), dependencies).then(result => {
        expect(result.success).toBe(false);
        expect(dependencies.sleep).not.toHaveBeenCalled();
        expect(client.deleteServiceAccountKey).toHaveBeenCalledExactlyOnceWith(KEY_NAME);
      });
    });

    it.each([401, 403])('does not treat token status %s as new-key propagation', async status => {
      const fetch = transport(() => signatureFailure, status);
      const { client, dependencies } = fresh();
      const result = await runGcpBootstrap(parameters(), dependencies);
      expect(result.error).toContain(`Token exchange failed: ${status}`);
      expect(dependencies.sleep).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(client.deleteServiceAccountKey).toHaveBeenCalledExactlyOnceWith(KEY_NAME);
    });

    it('does not retry a provider authorization failure after a successful token exchange', async () => {
      const fetch = transport(() => undefined);
      const tokenTransport = fetch.getMockImplementation()!;
      fetch.mockImplementation(async (input, init) => String(input).startsWith('https://run.googleapis.com/')
        ? Response.json(signatureFailure, { status: 403 }) : tokenTransport(input, init));
      const { client, dependencies } = fresh();
      const result = await runGcpBootstrap(parameters(), dependencies);
      expect(result.error).toContain('Cloud Run Admin API probe failed with 403');
      expect(dependencies.sleep).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(client.deleteServiceAccountKey).toHaveBeenCalledExactlyOnceWith(KEY_NAME);
    });

    it('does not retry or delete a rejected credential retained from earlier setup', async () => {
      transport(() => signatureFailure);
      const connectionRepo = new ConnectionRepository();
      connectionRepo.upsertVerifiedBatch([{ provider: 'cloudsql', scope: SCOPE, credentialsEncrypted: getSecretStore().encryptObject({ projectId: GCP_PROJECT_ID, credentials: json, region: 'us-central1' }) }]);
      const before = connectionRepo.findAll();
      const { client, dependencies } = fresh();
      const result = await runGcpBootstrap(parameters(), dependencies);
      expect(result).toMatchObject({ success: false, partialProgress: { credential: 'reused', connections: 'not-stored' } });
      expect(dependencies.sleep).not.toHaveBeenCalled();
      expect(client.createServiceAccountKey).not.toHaveBeenCalled();
      expect(client.deleteServiceAccountKey).not.toHaveBeenCalled();
      expect(connectionRepo.findAll()).toEqual(before);
    });
  });

  it('reports IAM as already enabled when observed before the saved apply', async () => {
    const client = makeClient();
    const result = await runGcpBootstrap({ project: seedProject(), gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT, authorization: { mode: 'explicit_confirm' } }, makeDependencies(client));
    expect(result).toMatchObject({ success: true, partialProgress: { iamService: 'already-enabled' } });
    expect(client.enableService).not.toHaveBeenCalled();
  });

  it('reuses only an exact verified repository credential for the fixed GCP identity', async () => {
    const connectionRepo = new ConnectionRepository();
    const secretStore = getSecretStore();
    connectionRepo.upsertVerifiedBatch([
      {
        provider: 'cloudrun',
        scope: null,
        credentialsEncrypted: secretStore.encryptObject({
          projectId: 'hls-property-care',
          credentials: serviceAccountJson({
            project_id: 'hls-property-care',
            client_email: 'hls-deploy@hls-property-care.iam.gserviceaccount.com',
          }),
        }),
      },
      {
        provider: 'cloudsql',
        scope: SCOPE,
        credentialsEncrypted: secretStore.encryptObject({
          projectId: GCP_PROJECT_ID,
          credentials: serviceAccountJson(),
          region: 'us-central1',
        }),
      },
    ]);
    const client = makeClient();
    const dependencies = makeDependencies(client);

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, dependencies);

    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
    expect(client.getServiceAccountKey).toHaveBeenCalledWith(KEY_NAME);
    expect(client.deleteServiceAccountKey).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      partialProgress: { credential: 'reused', connections: 'stored' },
    });
    const cloudRun = connectionRepo.findByProviderAndScope('cloudrun', SCOPE)!;
    const stored = getSecretStore().decryptObject<{
      credentials: string;
      runtimeServiceAccountEmail: string;
    }>(cloudRun.credentialsEncrypted);
    expect(JSON.parse(stored.credentials)).toMatchObject({
      project_id: GCP_PROJECT_ID,
      client_email: SERVICE_ACCOUNT_EMAIL,
    });
    expect(stored.runtimeServiceAccountEmail).toBe(RUNTIME_SERVICE_ACCOUNT_EMAIL);
  });

  it('stops credential reuse when the deployment identity is still missing after engine apply', async () => {
    const client = makeClient({ getServiceAccount: vi.fn(async (_projectId, accountId) => accountId === GCP_BOOTSTRAP_ACCOUNT_ID ? null : runtimeServiceAccount) });
    const result = await runGcpBootstrap({ project: seedProject(), gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT, authorization: { mode: 'explicit_confirm' } }, makeDependencies(client));
    expect(result.success).toBe(false);
    expect(client.getServiceAccountKey).not.toHaveBeenCalled();
    expect(client.createServiceAccount).not.toHaveBeenCalled();
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
  });

  it('does not reuse a stored credential whose exact key no longer exists', async () => {
    new ConnectionRepository().upsertVerifiedBatch([{
      provider: 'cloudrun',
      scope: SCOPE,
      credentialsEncrypted: getSecretStore().encryptObject({
        projectId: GCP_PROJECT_ID,
        credentials: serviceAccountJson(),
      }),
    }]);
    const client = makeClient({
      getServiceAccountKey: vi.fn(async () => null),
    });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, makeDependencies(client));

    expect(client.getServiceAccountKey).toHaveBeenCalledWith(KEY_NAME);
    expect(client.createServiceAccountKey).toHaveBeenCalledWith(
      GCP_PROJECT_ID,
      GCP_BOOTSTRAP_ACCOUNT_ID
    );
    expect(result).toMatchObject({ success: true, partialProgress: { credential: 'created' } });
  });

  it('does not reuse an exact-scope credential for another GCP project', async () => {
    const connectionRepo = new ConnectionRepository();
    connectionRepo.upsertVerifiedBatch([{
      provider: 'cloudrun',
      scope: SCOPE,
      credentialsEncrypted: getSecretStore().encryptObject({
        projectId: 'hls-property-care',
        credentials: serviceAccountJson({
          project_id: 'hls-property-care',
          client_email: 'hls-deploy@hls-property-care.iam.gserviceaccount.com',
        }),
      }),
    }]);
    const client = makeClient();
    const dependencies = makeDependencies(client);

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, dependencies);

    expect(client.createServiceAccountKey).toHaveBeenCalledWith(
      GCP_PROJECT_ID,
      GCP_BOOTSTRAP_ACCOUNT_ID
    );
    expect(result).toMatchObject({ success: true, partialProgress: { credential: 'created' } });
  });

  it('deletes a new key whose credential payload names a different key', async () => {
    const client = makeClient({
      createServiceAccountKey: vi.fn(async () => ({
        name: KEY_NAME,
        privateKeyData: Buffer.from(serviceAccountJson({
          private_key_id: 'different-key',
        })).toString('base64'),
      })),
    });
    const dependencies = makeDependencies(client);

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, dependencies);

    expect(result).toMatchObject({
      success: false,
      partialProgress: { credential: 'cleaned-up', connections: 'not-stored' },
    });
    expect(client.deleteServiceAccountKey).toHaveBeenCalledWith(KEY_NAME);
    expect(dependencies.prepareCloud).not.toHaveBeenCalled();
    expect(new ConnectionRepository().findAll()).toEqual([]);
  });

  it('deletes a newly created key and stores nothing when provider verification fails', async () => {
    const privateKeyData = Buffer.from(serviceAccountJson()).toString('base64');
    const client = makeClient({
      createServiceAccountKey: vi.fn(async () => ({ name: KEY_NAME, privateKeyData })),
    });
    const verifyProvider = vi.fn(async () => ({
      success: false,
      error: `provider echoed ${ADMIN_TOKEN} ${privateKeyData} ${PRIVATE_KEY} ${KEY_NAME}`,
    }));
    const dependencies = makeDependencies(client, { verifyProvider });
    const project = seedProject();

    const result = await runGcpBootstrap({
      project,
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, dependencies);

    expect(client.deleteServiceAccountKey).toHaveBeenCalledWith(KEY_NAME);
    expect(dependencies.verifyProvider).toHaveBeenCalled();
    expect(new ConnectionRepository().findByProviderAndScope('cloudrun', SCOPE)).toBeNull();
    expect(new ConnectionRepository().findByProviderAndScope('cloudsql', SCOPE)).toBeNull();
    expect(result).toMatchObject({
      success: false,
      partialProgress: {
        credential: 'cleaned-up',
        cloudPreparation: 'succeeded',
        connections: 'not-stored',
      },
    });
    const audit = new AuditRepository().findByAction('gcp.bootstrap.failed')[0];
    const serialized = JSON.stringify({ result, audit });
    expect(serialized).not.toContain(ADMIN_TOKEN);
    expect(serialized).not.toContain(privateKeyData);
    expect(serialized).not.toContain(PRIVATE_KEY);
    expect(serialized).not.toContain(KEY_NAME);
  });

  it('returns exact non-secret remediation when a new key cannot be cleaned up', async () => {
    const privateKeyData = Buffer.from(serviceAccountJson()).toString('base64');
    const cleanupProviderDetail = 'cleanup-provider-private-detail';
    const client = makeClient({
      createServiceAccountKey: vi.fn(async () => ({ name: KEY_NAME, privateKeyData })),
      deleteServiceAccountKey: vi.fn(async () => {
        throw new Error(cleanupProviderDetail);
      }),
    });
    const dependencies = makeDependencies(client, {
      verifyProvider: vi.fn(async () => ({ success: false, error: 'Provider verification failed.' })),
    });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, dependencies);

    expect(result).toMatchObject({
      success: false,
      partialProgress: { credential: 'cleanup-failed', connections: 'not-stored' },
      cleanupRequired: {
        provider: 'gcp',
        resourceType: 'service-account-key',
        resourceName: KEY_NAME,
        message: expect.stringContaining('Delete only this exact key'),
        retryCall: {
          project: 'hypervibe-cli',
          provider: 'cloudrun',
          action: 'bootstrap',
          gcpProjectId: GCP_PROJECT_ID,
          adminAuth: 'default',
        },
        retryCommand: 'hv_connections project="hypervibe-cli" provider="cloudrun" '
          + 'action="bootstrap" gcpProjectId="hypervibe" adminAuth="default"',
      },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).toContain(KEY_NAME);
    expect(serialized).not.toContain(cleanupProviderDetail);
    expect(serialized).not.toContain(privateKeyData);
    expect(serialized).not.toContain(PRIVATE_KEY);
    expect(new ConnectionRepository().findAll()).toEqual([]);
  });

  it('does not retry cleanup owned by the bootstrap client and preserves its safe key target', async () => {
    const client = makeClient({
      createServiceAccountKey: vi.fn(async () => {
        throw new GcpBootstrapKeyCleanupRequiredError(KEY_NAME);
      }),
    });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, makeDependencies(client));

    expect(client.deleteServiceAccountKey).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: false,
      partialProgress: { credential: 'cleanup-failed' },
      cleanupRequired: {
        resourceName: KEY_NAME,
        resourceType: 'service-account-key',
      },
    });
  });

  it('does not store either connection when the second provider verification fails', async () => {
    const client = makeClient();
    const verifyProvider = vi.fn(async (
      provider: 'cloudrun' | 'cloudsql',
      credentials: Record<string, unknown>
    ) => provider === 'cloudrun'
      ? {
          success: true,
          email: SERVICE_ACCOUNT_EMAIL,
          validatedCredentials: credentials,
        }
      : { success: false, error: `Cloud SQL rejected ${PRIVATE_KEY}` });
    const finishReview = vi.fn(() => true);
    const dependencies = makeDependencies(client, { verifyProvider, setupProject: vi.fn(async () => ({ success: true, mode: 'confirm' as const, planId: 'saved-setup', finishReview })) });

    const result = await runGcpBootstrap({
      project: seedProject(),
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, dependencies);

    expect(verifyProvider).toHaveBeenCalledTimes(2);
    expect(finishReview.mock.calls).toEqual([['failed']]);
    expect(client.deleteServiceAccountKey).toHaveBeenCalledWith(KEY_NAME);
    expect(new ConnectionRepository().findByProviderAndScope('cloudrun', SCOPE)).toBeNull();
    expect(new ConnectionRepository().findByProviderAndScope('cloudsql', SCOPE)).toBeNull();
    expect(result).toMatchObject({
      success: false,
      partialProgress: {
        providerVerification: { cloudrun: 'verified', cloudsql: 'failed' },
        credential: 'cleaned-up',
        connections: 'not-stored',
      },
    });
    expect(JSON.stringify(result)).not.toContain(PRIVATE_KEY);
  });

  it('uses keyless impersonation without creating static keys when ADC resolves a verified user email', async () => {
    const client = makeClient({
      getAuthenticatedUserEmail: vi.fn(async () => 'dave@landseaproperty.com'),
    });
    const setupProject = vi.fn(async (_input: unknown) => ({
      success: true,
      mode: 'confirm' as const,
      planId: 'keyless-plan',
      htmlPath: '/reports/keyless-plan.html',
      actions: [],
    }));
    const sleep = vi.fn(async () => {});
    let runAttempts = 0;
    const verifyProvider = vi.fn(async (
      provider: 'cloudrun' | 'cloudsql',
      credentials: Record<string, unknown>
    ) => {
      if (provider === 'cloudrun' && runAttempts++ === 0) {
        return {
          success: false,
          error: `Your Google sign-in could not impersonate ${SERVICE_ACCOUNT_EMAIL}. It needs Service Account Token Creator on that deployment account.`,
        };
      }
      return { success: true, email: SERVICE_ACCOUNT_EMAIL, validatedCredentials: credentials };
    });

    const project = seedProject();
    const result = await runGcpBootstrap({
      project,
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, makeDependencies(client, { setupProject, sleep, verifyProvider }));

    expect(result.success).toBe(true);
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(verifyProvider).toHaveBeenCalledTimes(3);

    const setupCall = setupProject.mock.calls[0]![0] as { contribution: { configuration: { files: Record<string, unknown> } } };
    const setupJson = JSON.stringify(setupCall.contribution.configuration.files['project-setup.tf.json']);
    expect(setupJson).toContain('iamcredentials.googleapis.com');
    expect(setupJson).toContain('user:dave@landseaproperty.com');
    expect(setupJson).toContain('roles/iam.serviceAccountTokenCreator');

    const storedRun = new ConnectionRepository().findByProviderAndScope('cloudrun', SCOPE);
    const storedSql = new ConnectionRepository().findByProviderAndScope('cloudsql', SCOPE);
    expect(storedRun?.status).toBe('verified');
    expect(storedSql?.status).toBe('verified');
    const decryptedRun = getSecretStore().decryptObject<{ credentials: string }>(storedRun!.credentialsEncrypted);
    expect(JSON.parse(decryptedRun.credentials)).toEqual({
      type: 'service_account',
      project_id: GCP_PROJECT_ID,
      client_email: SERVICE_ACCOUNT_EMAIL,
      auth_mode: 'impersonation',
      service_account_unique_id: serviceAccount.uniqueId,
    });

    // A subsequent bootstrap reuses the saved keyless impersonation connection without touching static keys.
    const reuseResult = await runGcpBootstrap({
      project,
      gcpProjectId: GCP_PROJECT_ID,
      billingAccountName: BILLING_ACCOUNT,
      authorization: { mode: 'explicit_confirm' },
    }, makeDependencies(client, { setupProject }));
    expect(reuseResult).toMatchObject({
      success: true,
      partialProgress: { credential: 'reused', connections: 'stored' },
    });
    expect(client.createServiceAccountKey).not.toHaveBeenCalled();
    expect(client.getServiceAccountKey).not.toHaveBeenCalled();
  });
});
