import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth } from 'google-auth-library';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import type { EnginePlanResult } from '../../adapters/engine/opentofu/engine.js';
import { configurationDigest, engineStatePaths, fileDigest } from '../../adapters/engine/opentofu/workspace.js';
import { executeGcpProjectSetup, gcpSetupBackend } from '../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { getSecretStore, SecretStore } from '../../adapters/secrets/secret-store.js';
import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';
import type { EngineConfiguration, EngineStateIdentity } from '../../domain/ports/infrastructure-engine.port.js';
import { PREVIEW_AUTHORIZATION, type SetupAuthorizationPolicy } from '../../domain/plan/setup-authorization.js';
import * as gcpProjectSetup from '../../domain/services/gcp-project-setup.service.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { registerConnectionsTools } from '../../tools/connections.tools.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import {
  resolveConnectionSetupAuthorization,
  resolveLaunchSetupAuthorization,
  validateLaunchSetupAuthorizationInputs,
} from '../setup-authorization.js';

const PLAN_ID = 'setup-11111111-2222-4333-8444-555555555555';
const OTHER_PLAN_ID = 'setup-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('setup authorization parsing and policy enforcement', () => {
  describe('resolveConnectionSetupAuthorization', () => {
    it('returns preview when neither confirm nor gcpSetupPlanId is supplied', () => {
      expect(resolveConnectionSetupAuthorization({ provider: 'cloudrun', action: 'prepare' }))
        .toEqual({ ok: true, authorization: PREVIEW_AUTHORIZATION });
      expect(resolveConnectionSetupAuthorization({ provider: 'cloudrun', action: 'bootstrap', confirm: false }))
        .toEqual({ ok: true, authorization: PREVIEW_AUTHORIZATION });
    });

    it('resolves valid gcpSetupPlanId without confirm into browser_approval for bootstrap and prepare', () => {
      for (const action of ['bootstrap', 'prepare'] as const) {
        expect(resolveConnectionSetupAuthorization({
          provider: 'cloudrun',
          action,
          gcpSetupPlanId: PLAN_ID,
        })).toEqual({ ok: true, authorization: { mode: 'browser_approval', planId: PLAN_ID } });
      }
    });

    it('resolves explicit confirm with or without a plan ID', () => {
      expect(resolveConnectionSetupAuthorization({
        provider: 'cloudrun',
        action: 'prepare',
        confirm: true,
      })).toEqual({ ok: true, authorization: { mode: 'explicit_confirm' } });

      expect(resolveConnectionSetupAuthorization({
        provider: 'cloudrun',
        action: 'bootstrap',
        confirm: true,
        gcpSetupPlanId: PLAN_ID,
      })).toEqual({ ok: true, authorization: { mode: 'explicit_confirm', planId: PLAN_ID } });
    });

    it('rejects malformed plan IDs, mismatched actions/providers, confirm=false with plan ID, and recovery conflicts', () => {
      for (const bad of [
        { provider: 'cloudrun', action: 'prepare', gcpSetupPlanId: 'setup-not-a-uuid' },
        { provider: 'cloudrun', action: 'prepare', gcpSetupPlanId: '../' + PLAN_ID },
        { provider: 'cloudrun', action: 'prepare', confirm: false, gcpSetupPlanId: PLAN_ID },
        { provider: 'cloudrun', action: 'bootstrap', gcpSetupPlanId: PLAN_ID, recoverProjectState: 'token' },
        { provider: 'cloudrun', action: 'bootstrap', confirm: true, gcpSetupPlanId: PLAN_ID, recoverProjectState: 'token' },
        { provider: 'railway', action: 'prepare', gcpSetupPlanId: PLAN_ID },
        { provider: 'cloudrun', action: 'verify', gcpSetupPlanId: PLAN_ID },
      ]) {
        expect(resolveConnectionSetupAuthorization(bad).ok).toBe(false);
      }
    });

    it('forces browser-only semantics for reCAPTCHA API preparation', () => {
      expect(resolveConnectionSetupAuthorization({
        provider: 'google-recaptcha',
        action: 'prepare',
        recaptchaApi: true,
      })).toEqual({ ok: true, authorization: PREVIEW_AUTHORIZATION });

      expect(resolveConnectionSetupAuthorization({
        provider: 'google-recaptcha',
        action: 'prepare',
        recaptchaApi: true,
        gcpSetupPlanId: PLAN_ID,
      })).toEqual({ ok: true, authorization: { mode: 'browser_approval', planId: PLAN_ID } });

      for (const bad of [
        { provider: 'google-recaptcha', action: 'prepare', recaptchaApi: true, confirm: true },
        { provider: 'google-recaptcha', action: 'prepare', recaptchaApi: true, confirm: true, gcpSetupPlanId: PLAN_ID },
        { provider: 'google-recaptcha', action: 'prepare', recaptchaApi: true, confirm: false },
        { provider: 'google-recaptcha', action: 'prepare', recaptchaApi: true, gcpSetupPlanId: 'bad-id' },
      ]) {
        expect(resolveConnectionSetupAuthorization(bad).ok).toBe(false);
      }
    });
  });

  describe('validateLaunchSetupAuthorizationInputs & resolveLaunchSetupAuthorization', () => {
    it('enforces mutual exclusion and plan/billing pairing at launch and migrate boundaries', () => {
      expect(validateLaunchSetupAuthorizationInputs({
        approveAccess: ['ci-release'],
        disallowChatCiRelease: true,
      })).toMatch(/browser approval/i);

      expect(validateLaunchSetupAuthorizationInputs({
        browserAccess: 'ci-release',
        gcpSetupPlanId: PLAN_ID,
        stopAfter: 'preview',
      })).toMatch(/stopAfter=ci-workflow/);

      expect(validateLaunchSetupAuthorizationInputs({
        browserAccess: 'ci-release',
        gcpSetupPlanId: PLAN_ID,
        stopAfter: 'ci-workflow',
      })).toBeUndefined();

      expect(validateLaunchSetupAuthorizationInputs({
        browserAccess: 'gcp-region',
      })).toMatch(/gcpSetupPlanId/);

      expect(validateLaunchSetupAuthorizationInputs({
        browserAccess: 'gcp-region',
        gcpSetupPlanId: PLAN_ID,
        approveAccess: ['gcp-region'],
      })).toMatch(/omitting approveAccess/);

      expect(validateLaunchSetupAuthorizationInputs({
        browserAccess: 'gcp-region',
        gcpSetupPlanId: PLAN_ID,
        isCiReleaseReport: (id) => id === PLAN_ID,
      })).toMatch(/browserAccess=ci-release/);

      expect(validateLaunchSetupAuthorizationInputs({
        gcpSetupPlanId: PLAN_ID,
      })).toMatch(/billing account/);

      expect(validateLaunchSetupAuthorizationInputs({
        browserAccess: 'gcp-setup',
        gcpSetupPlanId: PLAN_ID,
      })).toMatch(/billing account/);

      expect(validateLaunchSetupAuthorizationInputs({
        browserAccess: 'gcp-setup',
        gcpSetupPlanId: PLAN_ID,
        billingAccountName: 'billingAccounts/ABCDEF-123456-789ABC',
      })).toBeUndefined();

      // Rejects non-bootstrap approveAccess paired with gcpSetupPlanId without browserAccess.
      expect(validateLaunchSetupAuthorizationInputs({
        approveAccess: ['gcp-region'],
        gcpSetupPlanId: PLAN_ID,
        billingAccountName: 'billingAccounts/ABCDEF-123456-789ABC',
      })).toMatch(/browserAccess|gcp-setup/);
    });

    it('maps launch approval combinations into indivisible SetupAuthorization values', () => {
      // Legacy gcp-setup browser continuation omits browserAccess and approveAccess.
      expect(resolveLaunchSetupAuthorization({ gcpSetupPlanId: PLAN_ID }, 'gcp-setup'))
        .toEqual({ mode: 'browser_approval', planId: PLAN_ID });
      expect(resolveLaunchSetupAuthorization({ browserAccess: 'gcp-setup', gcpSetupPlanId: PLAN_ID }, 'gcp-setup'))
        .toEqual({ mode: 'browser_approval', planId: PLAN_ID });
      expect(resolveLaunchSetupAuthorization({ approveAccess: ['gcp-setup'], gcpSetupPlanId: PLAN_ID }, 'gcp-setup'))
        .toEqual({ mode: 'explicit_confirm', planId: PLAN_ID });
      expect(resolveLaunchSetupAuthorization({ approveAccess: ['gcp-setup'] }, 'gcp-setup'))
        .toEqual({ mode: 'explicit_confirm' });
      expect(resolveLaunchSetupAuthorization({}, 'gcp-setup'))
        .toEqual(PREVIEW_AUTHORIZATION);

      // Browser approval targets only the named accessId.
      expect(resolveLaunchSetupAuthorization({ browserAccess: 'ci-release', gcpSetupPlanId: PLAN_ID }, 'ci-release'))
        .toEqual({ mode: 'browser_approval', planId: PLAN_ID });
      expect(resolveLaunchSetupAuthorization({ browserAccess: 'ci-release', gcpSetupPlanId: PLAN_ID }, 'gcp-region'))
        .toEqual(PREVIEW_AUTHORIZATION);

      // Explicit approval preserves the supplied planId unless gcp-setup owns that planId.
      expect(resolveLaunchSetupAuthorization({ approveAccess: ['runtime-observer'], gcpSetupPlanId: PLAN_ID }, 'runtime-observer'))
        .toEqual({ mode: 'explicit_confirm', planId: PLAN_ID });
      expect(resolveLaunchSetupAuthorization({ approveAccess: ['gcp-region'], gcpSetupPlanId: PLAN_ID }, 'gcp-region'))
        .toEqual({ mode: 'explicit_confirm', planId: PLAN_ID });
      expect(resolveLaunchSetupAuthorization({ approveAccess: ['gcp-setup', 'gcp-region'], gcpSetupPlanId: PLAN_ID }, 'gcp-region'))
        .toEqual({ mode: 'explicit_confirm' });
    });
  });

  describe('executeGcpProjectSetup authorizationPolicy enforcement', () => {
    let dataDir: string;

    beforeEach(() => {
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-setup-auth-policy-'));
    });

    afterEach(() => {
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    function makeConfiguration(name: string): EngineConfiguration {
      return {
        files: {
          'access.tf.json': {
            resource: {
              google_project_iam_member: {
                [name]: {
                  project: 'policy-gcp-project',
                  role: `roles/${name}`,
                  member: 'serviceAccount:deploy@policy-gcp-project.iam.gserviceaccount.com',
                },
              },
            },
          },
        },
        resources: {
          [`google_project_iam_member.${name}`]: {
            actionId: `access:${name}`,
            kind: 'project',
            name,
          },
        },
      };
    }

    function makeEngine() {
      const plan = vi.fn(async (input: { configuration: EngineConfiguration; planId: string; state: EngineStateIdentity }): Promise<EnginePlanResult> => {
        const paths = engineStatePaths(input.state, dataDir);
        const planFile = path.join(paths.plans, `${input.planId}.tfplan`);
        fs.writeFileSync(planFile, input.planId);
        fs.writeFileSync(path.join(paths.plans, `${input.planId}.config.json`), JSON.stringify(input.configuration));
        const segmentId = `opentofu:${input.planId}`;
        const segment = {
          id: segmentId,
          engine: 'opentofu' as const,
          planDigest: fileDigest(planFile),
          configurationDigest: configurationDigest(input.configuration),
          engineVersion: '1.13.9',
          providerVersions: {},
        };
        return {
          ok: true,
          segmentId,
          planFile,
          blockers: [],
          unmanagedDeletes: [],
          segment,
          actions: Object.entries(input.configuration.resources).map(([address, mapping]) => ({
            id: mapping.actionId,
            type: 'create' as const,
            verified: true,
            resource: { kind: 'project' as const, provider: 'gcp', name: mapping.name },
            reason: 'Create grant',
            metadata: { engineSegment: { ...segment, addresses: [address] } },
          })),
        };
      });
      const apply = vi.fn(async (input: { approvedAddresses: string[] }) => ({
        outcomes: Object.fromEntries(input.approvedAddresses.map(address => [address, 'succeeded' as const])),
        diagnostics: [],
      }));
      return { plan, apply };
    }

    function baseParams(contributionId: string, authorizationPolicy?: SetupAuthorizationPolicy) {
      return {
        projectId: 'local-project',
        gcpProjectId: 'policy-gcp-project',
        dataDir,
        auth: { env: {}, redact: [] },
        authorization: PREVIEW_AUTHORIZATION,
        ...(authorizationPolicy && { authorizationPolicy }),
        contribution: { id: contributionId, configuration: makeConfiguration(contributionId) },
      };
    }

    it('rejects explicit_confirm (even with matching planId) and unapproved/superseded browser_approval under browser_only', async () => {
      const engine = makeEngine();
      const params = baseParams('frontend', 'browser_only');
      const catalog = new LocalReviewCatalog(dataDir);

      const first = await executeGcpProjectSetup(gcpSetupBackend, params, { engine });
      expect(first.success).toBe(true);
      const firstId = first.planId!;
      const firstArtifact = catalog.get(firstId)!;
      catalog.approve(firstId, firstArtifact.approval!.digest);

      // Supersede first preview with a second preview.
      const second = await executeGcpProjectSetup(gcpSetupBackend, params, { engine });
      expect(second.success).toBe(true);
      const secondId = second.planId!;
      expect(secondId).not.toBe(firstId);

      // explicit_confirm is rejected with or without the current planId.
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'explicit_confirm' },
      }, { engine })).success).toBe(false);
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'explicit_confirm', planId: secondId },
      }, { engine })).success).toBe(false);

      // Superseded approved plan ID is rejected.
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'browser_approval', planId: firstId },
      }, { engine })).success).toBe(false);

      // Unapproved current plan ID is rejected.
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'browser_approval', planId: secondId },
      }, { engine })).success).toBe(false);
      expect(engine.apply).not.toHaveBeenCalled();

      // Current browser approval applies once and cannot be replayed.
      const secondArtifact = catalog.get(secondId)!;
      catalog.approve(secondId, secondArtifact.approval!.digest);
      const applied = await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'browser_approval', planId: secondId },
      }, { engine });
      expect(applied).toMatchObject({ success: true, planId: secondId });
      expect(engine.apply).toHaveBeenCalledTimes(1);

      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'browser_approval', planId: secondId },
      }, { engine })).success).toBe(false);
      expect(engine.apply).toHaveBeenCalledTimes(1);
    });

    it('requires matching planId under plan_bound and enforces browser receipt whenever mode is browser_approval', async () => {
      const engine = makeEngine();
      const params = baseParams('bounded', 'plan_bound');
      const catalog = new LocalReviewCatalog(dataDir);

      const preview = await executeGcpProjectSetup(gcpSetupBackend, params, { engine });
      expect(preview.success).toBe(true);
      const planId = preview.planId!;

      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'explicit_confirm' },
      }, { engine })).success).toBe(false);

      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'explicit_confirm', planId: OTHER_PLAN_ID },
      }, { engine })).success).toBe(false);

      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'browser_approval', planId },
      }, { engine })).success).toBe(false);
      expect(engine.apply).not.toHaveBeenCalled();

      // Approving in the browser allows browser_approval to apply.
      const artifact = catalog.get(planId)!;
      catalog.approve(planId, artifact.approval!.digest);
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'browser_approval', planId },
      }, { engine })).success).toBe(true);
      expect(engine.apply).toHaveBeenCalledTimes(1);

      // A new preview also accepts explicit_confirm when bound to its exact planId.
      const second = await executeGcpProjectSetup(gcpSetupBackend, params, { engine });
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'explicit_confirm', planId: second.planId! },
      }, { engine })).success).toBe(true);
      expect(engine.apply).toHaveBeenCalledTimes(2);
    });

    it('prevents downgrading a saved browser_only or plan_bound policy at confirmation time', async () => {
      const engine = makeEngine();
      const browserPreview = await executeGcpProjectSetup(gcpSetupBackend, baseParams('downgrade-browser', 'browser_only'), { engine });
      expect(browserPreview.success).toBe(true);
      const browserId = browserPreview.planId!;

      // Omitting authorizationPolicy or passing any_confirmed cannot weaken a saved browser_only preview.
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...baseParams('downgrade-browser'),
        authorization: { mode: 'explicit_confirm', planId: browserId },
      }, { engine })).success).toBe(false);
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...baseParams('downgrade-browser', 'any_confirmed'),
        authorization: { mode: 'explicit_confirm', planId: browserId },
      }, { engine })).success).toBe(false);
      expect(engine.apply).not.toHaveBeenCalled();

      // Omitting authorizationPolicy cannot weaken a saved plan_bound preview into an unbound explicit_confirm.
      const boundPreview = await executeGcpProjectSetup(gcpSetupBackend, baseParams('downgrade-bound', 'plan_bound'), { engine });
      expect(boundPreview.success).toBe(true);
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...baseParams('downgrade-bound'),
        authorization: { mode: 'explicit_confirm' },
      }, { engine })).success).toBe(false);
      expect(engine.apply).not.toHaveBeenCalled();

      // Tampering with persisted authorizationPolicy on disk fails loudly.
      const plansDir = path.dirname(boundPreview.htmlPath!);
      const previewFile = fs.readdirSync(plansDir)
        .filter(name => /^setup-[a-f0-9]{64}\.json$/.test(name))
        .map(name => path.join(plansDir, name))
        .find(file => (JSON.parse(fs.readFileSync(file, 'utf8')) as { planId?: string }).planId === boundPreview.planId)!;
      const saved = JSON.parse(fs.readFileSync(previewFile, 'utf8'));
      fs.writeFileSync(previewFile, JSON.stringify({ ...saved, authorizationPolicy: 'unknown_policy' }));
      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...baseParams('downgrade-bound', 'plan_bound'),
        authorization: { mode: 'explicit_confirm', planId: boundPreview.planId! },
      }, { engine })).success).toBe(false);
      expect(engine.apply).not.toHaveBeenCalled();
    });

    it('still checks browser approval receipt under any_confirmed when authorization mode is browser_approval', async () => {
      const engine = makeEngine();
      const params = baseParams('addon', 'any_confirmed');
      const preview = await executeGcpProjectSetup(gcpSetupBackend, params, { engine });
      expect(preview.success).toBe(true);

      expect((await executeGcpProjectSetup(gcpSetupBackend, {
        ...params,
        authorization: { mode: 'browser_approval', planId: preview.planId! },
      }, { engine })).success).toBe(false);
      expect(engine.apply).not.toHaveBeenCalled();
    });
  });

  describe('hv_connections end-to-end browser approval boundary across Google setup capabilities', () => {
    let dataDir: string;
    let previousDataDir: string | undefined;

    beforeEach(() => {
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-conn-auth-e2e-'));
      previousDataDir = process.env.HYPERVIBE_DATA_DIR;
      process.env.HYPERVIBE_DATA_DIR = dataDir;
      SecretStore.resetInstance();
      SqliteAdapter.resetInstance();
      initializeDatabase(path.join(dataDir, 'hypervibe.db'));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      SecretStore.resetInstance();
      SqliteAdapter.resetInstance();
      if (previousDataDir === undefined) delete process.env.HYPERVIBE_DATA_DIR;
      else process.env.HYPERVIBE_DATA_DIR = previousDataDir;
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    function seedCloudRunApp() {
      const gcpProjectId = 'auth-boundary-project';
      const deployEmail = `hypervibe-deploy@${gcpProjectId}.iam.gserviceaccount.com`;
      const runtimeEmail = `hypervibe-runtime@${gcpProjectId}.iam.gserviceaccount.com`;
      const project = new ProjectRepository().create({
        name: 'auth-boundary-app',
        defaultPlatform: 'cloudrun',
        gitRemoteUrl: 'https://github.com/example/auth-boundary-app.git',
      });
      const connection = new ConnectionRepository().create({
        provider: 'cloudrun',
        scope: `example/auth-boundary-app#gcp:${gcpProjectId}`,
        credentialsEncrypted: getSecretStore().encryptObject({
          projectId: gcpProjectId,
          runtimeServiceAccountEmail: runtimeEmail,
          region: 'us-central1',
          credentials: JSON.stringify({
            type: 'service_account',
            project_id: gcpProjectId,
            private_key: 'not-used',
            client_email: deployEmail,
          }),
        }),
      });
      new ConnectionRepository().updateStatus(connection.id, 'verified');
      const spec = projectSpecSchema.parse({
        version: 1,
        project: project.name,
        environments: {
          staging: {
            hosting: { provider: 'cloudrun', region: 'us-central1', gcpProjectId },
            services: { web: {} },
          },
        },
      });
      new ProjectSpecRepository().insert(project.id, 1, spec);
      return { project, gcpProjectId, deployEmail, runtimeEmail };
    }

    function mockRealExecutor() {
      const appliedAddresses = new Set<string>();
      const apply = vi.fn(async (input: { approvedAddresses: string[] }) => {
        for (const address of input.approvedAddresses) appliedAddresses.add(address);
        return {
          outcomes: Object.fromEntries(input.approvedAddresses.map(address => [address, 'succeeded' as const])),
          diagnostics: [],
        };
      });
      const plan = vi.fn(async (input: { configuration: EngineConfiguration; planId: string; state: EngineStateIdentity }): Promise<EnginePlanResult> => {
        const paths = engineStatePaths(input.state, dataDir);
        const planFile = path.join(paths.plans, `${input.planId}.tfplan`);
        fs.writeFileSync(planFile, input.planId);
        fs.writeFileSync(path.join(paths.plans, `${input.planId}.config.json`), JSON.stringify(input.configuration));
        const segmentId = `opentofu:${input.planId}`;
        const segment = {
          id: segmentId,
          engine: 'opentofu' as const,
          planDigest: fileDigest(planFile),
          configurationDigest: configurationDigest(input.configuration),
          engineVersion: '1.13.9',
          providerVersions: {},
        };
        return {
          ok: true,
          segmentId,
          planFile,
          blockers: [],
          unmanagedDeletes: [],
          segment,
          actions: Object.entries(input.configuration.resources).map(([address, mapping]) => ({
            id: mapping.actionId,
            type: appliedAddresses.has(address) ? 'noop' as const : 'create' as const,
            verified: true,
            resource: { kind: 'project' as const, provider: 'gcp', name: mapping.name },
            reason: 'Reviewed grant',
            metadata: { engineSegment: { ...segment, addresses: [address] } },
          })),
        };
      });
      vi.spyOn(gcpProjectSetup, 'runGcpProjectSetup').mockImplementation((params) =>
        executeGcpProjectSetup(gcpSetupBackend, { ...params, dataDir }, { engine: { plan, apply } })
      );
      return { plan, apply };
    }

    it('blocks unapproved, superseded, and confirm-bypassed continuations for GCS add-on and HTTPS frontend prepare', async () => {
      const { project, gcpProjectId, deployEmail } = seedCloudRunApp();
      const { apply } = mockRealExecutor();
      vi.spyOn(GoogleAuth.prototype, 'getClient').mockResolvedValue({
        getAccessToken: async () => ({ token: 'synthetic-admin-token' }),
      } as never);
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.endsWith(`/projects/${gcpProjectId}`)) {
          return Response.json({ name: 'projects/12345', projectId: gcpProjectId, state: 'ACTIVE' });
        }
        if (url.includes('/services/')) {
          const service = url.split('/').at(-1)!;
          return Response.json({
            name: `projects/12345/services/${service}`,
            parent: 'projects/12345',
            config: { name: service },
            state: 'ENABLED',
          });
        }
        if (url.endsWith(':getIamPolicy')) {
          return Response.json({
            version: 1,
            etag: 'observed',
            bindings: [
              { role: 'roles/storage.viewer', members: [`serviceAccount:${deployEmail}`] },
              { role: 'roles/compute.loadBalancerAdmin', members: [`serviceAccount:${deployEmail}`] },
              { role: 'roles/certificatemanager.owner', members: [`serviceAccount:${deployEmail}`] },
            ],
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      }));

      const ctx = createCommandContext();
      const commands = new CommandRegistry();
      registerConnectionsTools(commands, ctx);
      const catalog = new LocalReviewCatalog(dataDir);

      // 1. Add-on preparation (gcsAccess='inspect'): gcpSetupPlanId without confirm requires browser approval.
      const gcsBase = {
        action: 'prepare',
        provider: 'cloudrun',
        project: project.name,
        environment: 'staging',
        gcsAccess: 'inspect',
      };
      const gcsFirst = await commands.execute('hv_connections', gcsBase);
      expect(gcsFirst.ok).toBe(true);
      const gcsFirstId = (gcsFirst.data as { planId: string }).planId;
      catalog.approve(gcsFirstId, catalog.get(gcsFirstId)!.approval!.digest);

      const gcsSecond = await commands.execute('hv_connections', gcsBase);
      expect(gcsSecond.ok).toBe(true);
      const gcsSecondId = (gcsSecond.data as { planId: string }).planId;

      // Unapproved current plan ID and superseded approved plan ID both fail with zero applies.
      expect((await commands.execute('hv_connections', { ...gcsBase, adminAuth: 'default', gcpSetupPlanId: gcsSecondId })).ok).toBe(false);
      expect((await commands.execute('hv_connections', { ...gcsBase, adminAuth: 'default', gcpSetupPlanId: gcsFirstId })).ok).toBe(false);
      expect(apply).not.toHaveBeenCalled();

      // Current browser approval applies once.
      catalog.approve(gcsSecondId, catalog.get(gcsSecondId)!.approval!.digest);
      const gcsApplied = await commands.execute('hv_connections', { ...gcsBase, adminAuth: 'default', gcpSetupPlanId: gcsSecondId });
      expect(gcsApplied.ok).toBe(true);
      expect(apply).toHaveBeenCalledTimes(1);

      // 2. Browser-only capability (frontendAccess='lifecycle'): confirm=true cannot bypass browser approval.
      const frontendBase = {
        action: 'prepare',
        provider: 'cloudrun',
        project: project.name,
        environment: 'staging',
        frontendAccess: 'lifecycle',
      };
      const fePreview = await commands.execute('hv_connections', frontendBase);
      expect(fePreview.ok, JSON.stringify(fePreview)).toBe(true);
      const fePlanId = (fePreview.data as { planId: string }).planId;

      // Explicit confirm (with or without planId) and unapproved browser continuation are rejected.
      expect((await commands.execute('hv_connections', { ...frontendBase, confirm: true })).ok).toBe(false);
      expect((await commands.execute('hv_connections', { ...frontendBase, confirm: true, gcpSetupPlanId: fePlanId })).ok).toBe(false);
      expect((await commands.execute('hv_connections', { ...frontendBase, gcpSetupPlanId: fePlanId })).ok).toBe(false);
      expect(apply).toHaveBeenCalledTimes(1);

      // Approving in the browser allows the exact plan to apply once.
      catalog.approve(fePlanId, catalog.get(fePlanId)!.approval!.digest);
      const feApplied = await commands.execute('hv_connections', { ...frontendBase, gcpSetupPlanId: fePlanId });
      expect(feApplied.ok).toBe(true);
      expect(apply).toHaveBeenCalledTimes(2);
    });
  });
});
