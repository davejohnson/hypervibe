import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../../application/context.js';
import { createCommandRegistry } from '../../application/commands.js';
import { formatCommandResult } from '../../application/presentation.js';
import { requiredConnectionChecklist } from '../../application/spec-connections.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import {
  APPSTORE_PLUGIN_PACKAGE,
  IOS_OPERATIONS,
  validateAppStoreCiSecrets,
  validateIosPluginActions,
} from '../../domain/plan/ios-action.contract.js';
import {
  applyIosActionThroughRegistry,
  planIosThroughRegistry,
  registerBuiltinIosIntegration,
  resolveAppStoreCiSecretsThroughRegistry,
  resolveAppStoreSubmissionClientThroughRegistry,
} from '../../domain/registry/ios-integration.registry.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { registerBuiltinAppStoreBridge } from '../../domain/services/appstore-builtin-bridge.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import {
  createPluginIosApplyContext,
  createPluginIosPlanContext,
  createPluginReadContext,
  definePlugin,
  getPluginCommand,
  registerPlugin,
  resetPlugins,
  unregisterPlugin,
  type HypervibePlugin,
} from '../index.js';

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-plugin-api-v3-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
  resetPlugins();
  registerBuiltinAppStoreBridge();
});

afterEach(() => {
  resetPlugins();
  registerBuiltinAppStoreBridge();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(directory, { recursive: true, force: true });
});

function basePlugin(overrides: Partial<HypervibePlugin> = {}): HypervibePlugin {
  return definePlugin({
    apiVersion: 3,
    name: '@test/plugin-v3',
    version: '1.0.0',
    description: 'Test API v3 plugin',
    ...overrides,
  });
}

describe('Plugin API v3: commands registration, confirmation safety, and execution', () => {
  it('requires apiVersion 3 for commands and iosIntegration', () => {
    expect(() => registerPlugin(basePlugin({
      apiVersion: 2,
      commands: [{
        name: 'hv_sample_read',
        description: 'Read sample',
        access: 'read',
        inputShape: {},
        execute: (ctx) => ctx.commandSuccess({ ok: true }),
      }],
    }))).toThrow(/requires apiVersion 3/);

    expect(() => registerPlugin(basePlugin({
      apiVersion: 2,
      iosIntegration: {
        provider: 'appstoreconnect',
        plan: async () => ({ actions: [], warnings: [] }),
        applyAction: async () => ({ success: true, message: 'ok' }),
        ciSecrets: () => ({ secrets: [] }),
        submissionClient: () => ({ error: 'missing', connectionMissing: true }),
      },
    }))).toThrow(/requires apiVersion 3/);
  });

  it('rejects built-in collisions, reserved CLI roots, reserved App Store commands without iosIntegration, and invalid confirmation schemas atomically', () => {
    // Built-in command collision
    expect(() => registerPlugin(basePlugin({
      commands: [{
        name: 'hv_plan',
        description: 'Collision',
        access: 'read',
        inputShape: {},
        execute: (ctx) => ctx.commandSuccess({}),
      }],
    }))).toThrow(/conflicts with an existing or reserved command/);

    // Reserved CLI root collision
    for (const badName of ['hv_install_extra', 'hv_plugin_extra', 'hv_mcp_extra', 'hv_diagram_extra', 'hv_reviews_extra']) {
      expect(() => registerPlugin(basePlugin({
        commands: [{
          name: badName,
          description: 'Reserved root',
          access: 'read',
          inputShape: {},
          execute: (ctx) => ctx.commandSuccess({}),
        }],
      }))).toThrow(/reserved CLI path/);
    }

    // Reserved App Store Connect commands cannot be claimed without iosIntegration
    for (const reserved of ['hv_appstore_status', 'hv_appstore_submit']) {
      expect(() => registerPlugin(basePlugin({
        commands: [{
          name: reserved,
          description: 'Spoofed App Store command',
          access: 'read',
          inputShape: {},
          execute: (ctx) => ctx.commandSuccess({}),
        }],
      }))).toThrow(/reserved App Store Connect command/);
    }

    // Confirmation safety (OWASP A06): reject coerced, defaulted, overwritten, or transformed booleans
    expect(() => registerPlugin(basePlugin({
      commands: [{
        name: 'hv_sample_coerced',
        description: 'Bad coerced confirm',
        access: 'write',
        inputShape: { confirm: z.coerce.boolean().optional() },
        execute: (ctx) => ctx.commandSuccess({}),
      }],
    }))).toThrow(/plain non-coerced z\.boolean\(\)\.optional\(\)/);

    expect(() => registerPlugin(basePlugin({
      commands: [{
        name: 'hv_sample_default_true',
        description: 'Bad default confirm',
        access: 'write',
        inputShape: { confirm: z.boolean().default(true) },
        execute: (ctx) => ctx.commandSuccess({}),
      }],
    }))).toThrow(/without defaults or transforms/);

    expect(() => registerPlugin(basePlugin({
      commands: [{
        name: 'hv_sample_overwrite_true',
        description: 'Bad overwrite confirm',
        access: 'write',
        inputShape: { confirm: z.boolean().overwrite(() => true).optional() },
        execute: (ctx) => ctx.commandSuccess({}),
      }],
    }))).toThrow(/without checks or overwrites/);

    expect(() => registerPlugin(basePlugin({
      commands: [{
        name: 'hv_sample_transform_true',
        description: 'Bad transform confirm',
        access: 'write',
        inputShape: { confirm: z.boolean().transform(() => true).optional() },
        execute: (ctx) => ctx.commandSuccess({}),
      }],
    }))).toThrow(/Transforms cannot be represented in JSON Schema|plain non-coerced/);

    // Atomic rollback: invalid command must not leave a declared provider registered
    expect(() => registerPlugin(basePlugin({
      providers: [{
        name: 'atomic-test',
        displayName: 'Atomic Test',
        category: 'email',
        credentialsSchema: z.object({ apiKey: z.string().min(1) }),
        factory: () => ({}),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Atomic Test',
          tokenType: 'API key',
          setupUrl: 'https://example.test',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="atomic-test" action="connect"',
        },
      }],
      commands: [{
        name: 'hv_install_bad',
        description: 'Invalid root',
        access: 'read',
        inputShape: {},
        execute: (ctx) => ctx.commandSuccess({}),
      }],
    }))).toThrow(/reserved CLI path/);
    expect(providerRegistry.has('atomic-test')).toBe(false);
  });

  it('registers plugin commands in CommandRegistry with explicit access, strict input parsing, presentation labels, and revokes execution after unregistration', async () => {
    const statusExecute = vi.fn((ctx, args) => ctx.commandSuccess({ target: args.target, healthy: true }));
    registerPlugin(basePlugin({
      commands: [
        {
          name: 'hv_demo_status',
          description: 'Read-only demo status command',
          presentationLabel: 'DEMO STATUS',
          access: 'read',
          inputShape: { target: z.string().min(1) },
          execute: statusExecute,
        },
        {
          name: 'hv_demo_apply',
          description: 'Mutating demo command with safe confirm',
          access: 'write',
          inputShape: { confirm: z.boolean().optional() },
          execute: (ctx, args) => args.confirm === true
            ? ctx.commandSuccess({ applied: true })
            : ctx.commandError('CONFIRM_REQUIRED', 'Confirm demo apply?'),
        },
      ],
    }));

    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);

    expect(registry.get('hv_demo_status')?.access).toBe('read');
    expect(registry.get('hv_demo_apply')?.access).toBe('write');

    // Strict input validation rejects unknown fields
    const typo = await registry.execute('hv_demo_status', { target: 'app', bogus: 1 });
    expect(typo).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });

    const ok = await registry.execute('hv_demo_status', { target: 'app' });
    expect(ok).toMatchObject({ ok: true, data: { target: 'app', healthy: true } });
    expect(formatCommandResult('hv_demo_status', ok)).toContain('DEMO STATUS');

    // Literal confirm: false stays false and does not bypass confirmation
    const explicitFalse = await registry.execute('hv_demo_apply', { confirm: false });
    expect(explicitFalse).toMatchObject({
      ok: false,
      error: { code: 'CONFIRM_REQUIRED' },
      confirmation: { retryInput: { confirm: true } },
    });

    // Confirmation metadata is attached automatically when returning CONFIRM_REQUIRED
    const needsConfirm = await registry.execute('hv_demo_apply', {});
    expect(needsConfirm).toMatchObject({
      ok: false,
      error: { code: 'CONFIRM_REQUIRED' },
      confirmation: { retryInput: { confirm: true } },
    });

    // Unregistering revokes execution on already-created CommandRegistry instances
    statusExecute.mockClear();
    expect(unregisterPlugin('@test/plugin-v3')).toBe(true);
    expect(getPluginCommand('hv_demo_status')).toBeUndefined();
    const afterRemoval = await registry.execute('hv_demo_status', { target: 'app' });
    expect(afterRemoval).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } });
    expect(statusExecute).not.toHaveBeenCalled();
  });
});

describe('Plugin API v3: iOS action validation, scoped contexts, and missing-plugin fail-closed checks', () => {
  it('validates plugin-emitted iOS actions, target bundle IDs, and complete CI secret sets strictly', async () => {
    const valid = validateIosPluginActions([
      {
        id: 'ios:bundle-id:com.example.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.example.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'Register bundle ID',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.example.app' },
      },
    ], 'com.example.app');
    expect(valid).toHaveLength(1);

    // Rejects mismatched Apple bundle ID at plan validation time (OWASP A01)
    expect(() => validateIosPluginActions([
      {
        id: 'ios:bundle-id:com.other.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.other.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'Wrong bundle ID',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.other.app' },
      },
    ], 'com.example.app')).toThrow(/does not match the current environment spec bundle ID/);

    // Rejects spoofed provider
    expect(() => validateIosPluginActions([
      {
        id: 'dns:spoof',
        type: 'create',
        resource: { kind: 'domain', name: 'example.com', provider: 'cloudflare' },
        verified: true,
        reason: 'Spoofed',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.example.app' },
      },
    ], 'com.example.app')).toThrow(/invalid iOS action/);

    // Rejects forged engineSegment
    expect(() => validateIosPluginActions([
      {
        id: 'ios:bundle-id:com.example.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.example.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'Forged segment',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.example.app', engineSegment: { id: 'forged' } },
      },
    ], 'com.example.app')).toThrow(/engineSegment/);

    // Rejects dependency outside plugin's own iOS actions
    expect(() => validateIosPluginActions([
      {
        id: 'ios:bundle-id:com.example.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.example.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'External dep',
        dependsOn: ['database:postgres'],
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.example.app' },
      },
    ], 'com.example.app')).toThrow(/outside its own iOS actions/);

    // Rejects wrong bundle ID before dispatching applyAction to any integration
    const applySpy = vi.fn(async () => ({ success: true, message: 'should not run' }));
    registerBuiltinIosIntegration({
      owner: 'spy',
      plan: async () => ({
        actions: [{
          id: 'ios:bundle-id:com.other.app',
          type: 'create',
          resource: { kind: 'ios', name: 'com.other.app', provider: 'appstoreconnect' },
          verified: true,
          reason: 'Wrong bundle',
          metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.other.app' },
        }],
        warnings: [],
      }),
      applyAction: applySpy,
      ciSecrets: () => ({ secrets: [{ name: 'APP_STORE_CONNECT_KEY_ID', value: 'only-one' }], error: 'incomplete' }),
      submissionClient: () => ({ error: 'missing', connectionMissing: true }),
    });
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'bundle-check', defaultPlatform: 'railway' });
    const envSpec = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      deploy: { strategy: 'branch', branch: 'main', trigger: 'ci' },
      services: { web: {} },
      ios: {
        bundleId: 'com.example.app',
        testflight: { groups: { staging: {} } },
        release: {
          services: ['web'],
          build: { command: 'fastlane ios', ipaPath: 'app.ipa', requiredSecrets: [] },
          signing: { provider: 'project' },
          testflight: { groups: ['staging'] },
        },
      },
    });
    await expect(planIosThroughRegistry({ project, environmentSpec: envSpec, environment: null }))
      .rejects.toThrow(/does not match the current environment spec bundle ID/);
    const applyMismatch = await applyIosActionThroughRegistry({
      project,
      envName: 'staging',
      environmentSpec: envSpec,
      action: {
        id: 'ios:bundle-id:com.other.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.other.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'Wrong bundle',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.other.app' },
      },
    });
    expect(applyMismatch.success).toBe(false);
    expect(applyMismatch.error).toMatch(/does not match the current environment spec bundle ID/);
    expect(applySpy).not.toHaveBeenCalled();
    // Error result must never leak partial secrets
    expect(resolveAppStoreCiSecretsThroughRegistry({ environmentSpec: envSpec })).toEqual({
      secrets: [],
      error: 'incomplete',
    });

    // CI secret allowlist requires all three non-empty credentials (OWASP A10)
    expect(validateAppStoreCiSecrets([
      { name: 'APP_STORE_CONNECT_KEY_ID', value: 'k' },
      { name: 'APP_STORE_CONNECT_ISSUER_ID', value: 'i' },
      { name: 'APP_STORE_CONNECT_PRIVATE_KEY', value: 'p' },
    ])).toHaveLength(3);
    expect(() => validateAppStoreCiSecrets([
      { name: 'APP_STORE_CONNECT_KEY_ID', value: 'k' },
    ])).toThrow(/incomplete CI credentials/);
    expect(() => validateAppStoreCiSecrets([
      { name: 'APP_STORE_CONNECT_KEY_ID', value: ' ' },
      { name: 'APP_STORE_CONNECT_ISSUER_ID', value: 'i' },
      { name: 'APP_STORE_CONNECT_PRIVATE_KEY', value: 'p' },
    ])).toThrow(/empty value/);
    expect(() => validateAppStoreCiSecrets([
      { name: 'AWS_SECRET_ACCESS_KEY', value: 'nope' },
    ])).toThrow(/unexpected CI secret/);
  });

  it('binds plan context read-only and apply context strictly to the resolved target environment', () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'ios-app', defaultPlatform: 'railway' });
    const otherProject = ctx.repos.projects.create({ name: 'other-app', defaultPlatform: 'railway' });
    const env = ctx.repos.environments.create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'railway',
        projectId: 'rp-1',
        services: { web: { serviceId: 'svc-1' } },
        ios: { bundleIdResourceId: 'bid-1' },
      },
    });
    const otherEnv = ctx.repos.environments.create({
      projectId: otherProject.id,
      name: 'staging',
      platformBindings: {
        provider: 'railway',
        ios: { appId: 'other-app-id' },
      },
    });
    const conn = ctx.repos.connections.create({
      provider: 'appstoreconnect',
      scope: 'com.example.app',
      credentialsEncrypted: ctx.secretStore.encryptObject({ keyId: 'K1', issuerId: 'I1', privateKey: 'PK1' }),
    });

    const readCtx = createPluginReadContext(ctx, new Set(['appstoreconnect']));
    expect(readCtx.resolveVerifiedConnection('appstoreconnect', 'com.example.app')).toMatchObject({ kind: 'unverified' });
    expect(() => readCtx.resolveVerifiedConnection('github')).toThrow(/undeclared provider/);

    ctx.repos.connections.updateStatus(conn.id, 'verified');
    expect(readCtx.resolveVerifiedConnection<{ keyId: string }>('appstoreconnect', 'com.example.app')).toMatchObject({
      kind: 'ok',
      credentials: { keyId: 'K1' },
    });

    // Plan context is read-only and bound to the single target environment
    const planCtx = createPluginIosPlanContext(new Set(['appstoreconnect']), env.id);
    expect(planCtx.readIosBindings()).toEqual({ bundleIdResourceId: 'bid-1' });
    expect('mergeIosBindings' in planCtx).toBe(false);

    // Apply context is bound strictly to (project.id, envName) and cannot touch other projects
    const applyCtx = createPluginIosApplyContext(new Set(['appstoreconnect']), project.id, 'staging');
    applyCtx.mergeIosBindings((current) => ({ ...current, appId: 'app-123' }));
    const updated = ctx.repos.environments.findById(env.id)!;
    expect(updated.platformBindings.ios).toMatchObject({ bundleIdResourceId: 'bid-1', appId: 'app-123' });
    expect(updated.platformBindings.projectId).toBe('rp-1');
    expect(updated.platformBindings.services).toEqual({ web: { serviceId: 'svc-1' } });
    // Sibling project's environment bindings remain untouched
    expect(ctx.repos.environments.findById(otherEnv.id)!.platformBindings.ios).toEqual({ appId: 'other-app-id' });
  });

  it('fails closed without an iOS plugin and recovers across preflight, checklist, plan, apply, CI secrets, and submission once the plugin is registered', async () => {
    const savedBuiltinProvider = providerRegistry.get('appstoreconnect');
    registerBuiltinIosIntegration(undefined);
    providerRegistry.unregister('appstoreconnect');

    try {
      const ctx = createCommandContext();
      const project = ctx.repos.projects.create({ name: 'ios-app', defaultPlatform: 'railway' });
      const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
      // Even if a verified App Store Connect credential is stored in SQLite, missing plugin must report plugin_missing.
      const conn = ctx.repos.connections.create({
        provider: 'appstoreconnect',
        scope: 'com.example.app',
        credentialsEncrypted: ctx.secretStore.encryptObject({ keyId: 'K1', issuerId: 'I1', privateKey: 'PK1' }),
      });
      ctx.repos.connections.updateStatus(conn.id, 'verified');

      const envSpec = environmentSpecSchema.parse({
        hosting: { provider: 'railway' },
        deploy: { strategy: 'branch', branch: 'main', trigger: 'ci' },
        services: { web: {} },
        ios: {
          bundleId: 'com.example.app',
          appName: 'Example',
          testflight: { groups: { staging: {} } },
          release: {
            services: ['web'],
            build: { command: 'bundle exec fastlane ios release', ipaPath: 'app.ipa', requiredSecrets: [] },
            signing: { provider: 'project' },
            testflight: { groups: ['staging'] },
          },
        },
      });
      const spec = projectSpecSchema.parse({
        version: 1,
        project: project.name,
        environments: { staging: envSpec },
      });

      const preflight = new PlanService().preflight(envSpec, 'staging', spec);
      expect(preflight).toContainEqual(expect.objectContaining({
        category: 'prerequisite',
        provider: 'appstoreconnect',
        reason: expect.stringContaining(`hypervibe plugin add ${APPSTORE_PLUGIN_PACKAGE}`),
      }));

      const checklist = requiredConnectionChecklist(ctx, spec);
      expect(checklist.required).toContainEqual(expect.objectContaining({
        provider: 'appstoreconnect',
        status: 'plugin_missing',
        guidance: expect.stringContaining(`hypervibe plugin add ${APPSTORE_PLUGIN_PACKAGE}`),
      }));
      expect(checklist.missing).toContainEqual(expect.objectContaining({
        provider: 'appstoreconnect',
        status: 'plugin_missing',
      }));

      const planned = await planIosThroughRegistry({ project, environmentSpec: envSpec, environment: env });
      expect(planned.actions).toEqual([]);
      expect(planned.warnings[0]).toContain(`hypervibe plugin add ${APPSTORE_PLUGIN_PACKAGE}`);

      const action = {
        id: 'ios:bundle-id:com.example.app',
        type: 'create' as const,
        resource: { kind: 'ios' as const, name: 'com.example.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'Register',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.example.app' },
      };
      const applied = await applyIosActionThroughRegistry({
        project,
        envName: 'staging',
        environmentSpec: envSpec,
        action,
      });
      expect(applied).toMatchObject({
        success: false,
        status: 'blocked',
        error: expect.stringContaining(`hypervibe plugin add ${APPSTORE_PLUGIN_PACKAGE}`),
      });

      const ciSecrets = resolveAppStoreCiSecretsThroughRegistry({ environmentSpec: envSpec });
      expect(ciSecrets.secrets).toEqual([]);
      expect(ciSecrets.error).toContain(`hypervibe plugin add ${APPSTORE_PLUGIN_PACKAGE}`);

      const submission = resolveAppStoreSubmissionClientThroughRegistry('com.example.app');
      expect(submission).toMatchObject({
        pluginMissing: true,
        error: expect.stringContaining(`hypervibe plugin add ${APPSTORE_PLUGIN_PACKAGE}`),
      });

      // Recovery: install/register the App Store Connect API v3 plugin and verify every seam succeeds.
      registerPlugin(definePlugin({
        apiVersion: 3,
        name: APPSTORE_PLUGIN_PACKAGE,
        version: '1.0.0',
        description: 'App Store Connect recovery test plugin',
        providers: [{
          name: 'appstoreconnect',
          displayName: 'App Store Connect',
          category: 'appstore',
          credentialsSchema: z.object({ keyId: z.string(), issuerId: z.string(), privateKey: z.string() }),
          factory: () => ({}),
          guidance: {
            setupMethod: 'manual',
            displayName: 'App Store Connect',
            tokenType: 'API key',
            setupUrl: 'https://appstoreconnect.apple.com',
            permissions: ['App Manager'],
            credentialExample: 'hv_connections provider="appstoreconnect" action="connect"',
          },
        }],
        iosIntegration: {
          provider: 'appstoreconnect',
          packageName: APPSTORE_PLUGIN_PACKAGE,
          plan: async (planCtx) => {
            expect('mergeIosBindings' in planCtx).toBe(false);
            return { actions: [action], warnings: [] };
          },
          applyAction: async (applyCtx) => {
            applyCtx.mergeIosBindings((cur) => ({ ...cur, bundleIdResourceId: 'recovered-bid' }));
            return { success: true, message: 'Recovered apply' };
          },
          ciSecrets: () => ({
            secrets: [
              { name: 'APP_STORE_CONNECT_KEY_ID', value: 'K1' },
              { name: 'APP_STORE_CONNECT_ISSUER_ID', value: 'I1' },
              { name: 'APP_STORE_CONNECT_PRIVATE_KEY', value: 'PK1' },
            ],
          }),
          submissionClient: () => ({
            client: {
              findAppByBundleId: async () => ({ id: 'app-1', bundleId: 'com.example.app', name: 'Example' }),
              getEditableAppStoreVersion: async () => null,
              getAppStoreVersionBuild: async () => null,
              submitForReview: async () => ({ reviewSubmission: { id: 'sub-1', state: 'WAITING_FOR_REVIEW' }, reusedExistingSubmission: false }),
            },
          }),
        },
      }));

      const recoveredPreflight = new PlanService().preflight(envSpec, 'staging', spec);
      expect(recoveredPreflight.some((block) => block.category === 'prerequisite' && block.provider === 'appstoreconnect')).toBe(false);

      const recoveredChecklist = requiredConnectionChecklist(ctx, spec);
      expect(recoveredChecklist.required).toContainEqual(expect.objectContaining({
        provider: 'appstoreconnect',
        status: 'verified',
      }));

      const recoveredPlan = await planIosThroughRegistry({ project, environmentSpec: envSpec, environment: env });
      expect(recoveredPlan.actions).toHaveLength(1);
      expect(recoveredPlan.warnings).toEqual([]);

      const recoveredApply = await applyIosActionThroughRegistry({
        project,
        envName: 'staging',
        environmentSpec: envSpec,
        action,
      });
      expect(recoveredApply).toMatchObject({ success: true, message: 'Recovered apply' });
      expect(ctx.repos.environments.findById(env.id)!.platformBindings.ios).toMatchObject({ bundleIdResourceId: 'recovered-bid' });

      const recoveredCiSecrets = resolveAppStoreCiSecretsThroughRegistry({ environmentSpec: envSpec });
      expect(recoveredCiSecrets.error).toBeUndefined();
      expect(recoveredCiSecrets.secrets).toHaveLength(3);

      const recoveredSubmission = resolveAppStoreSubmissionClientThroughRegistry('com.example.app');
      expect('client' in recoveredSubmission).toBe(true);
    } finally {
      unregisterPlugin(APPSTORE_PLUGIN_PACKAGE);
      if (savedBuiltinProvider && !providerRegistry.has('appstoreconnect')) {
        providerRegistry.register(savedBuiltinProvider);
      }
      registerBuiltinAppStoreBridge();
    }
  });
});
