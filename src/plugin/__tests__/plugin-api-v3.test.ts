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
  createPluginIosBindingContext,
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

    // Confirmation safety (OWASP A06): reject coerced booleans and defaulted booleans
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

  it('registers plugin commands in CommandRegistry with explicit access, strict input parsing, presentation labels, and clean unregistration', async () => {
    registerPlugin(basePlugin({
      commands: [
        {
          name: 'hv_demo_status',
          description: 'Read-only demo status command',
          presentationLabel: 'DEMO STATUS',
          access: 'read',
          inputShape: { target: z.string().min(1) },
          execute: (ctx, args) => ctx.commandSuccess({ target: args.target, healthy: true }),
        },
        {
          name: 'hv_demo_apply',
          description: 'Mutating demo command with safe confirm',
          access: 'write',
          inputShape: { confirm: z.boolean().optional() },
          execute: (ctx, args) => args.confirm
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

    // Confirmation metadata is attached automatically when returning CONFIRM_REQUIRED
    const needsConfirm = await registry.execute('hv_demo_apply', {});
    expect(needsConfirm).toMatchObject({
      ok: false,
      error: { code: 'CONFIRM_REQUIRED' },
      confirmation: { retryInput: { confirm: true } },
    });

    expect(unregisterPlugin('@test/plugin-v3')).toBe(true);
    expect(getPluginCommand('hv_demo_status')).toBeUndefined();
  });
});

describe('Plugin API v3: iOS action validation, scoped contexts, and missing-plugin fail-closed checks', () => {
  it('validates plugin-emitted iOS actions and CI secret allowlists strictly', () => {
    const valid = validateIosPluginActions([
      {
        id: 'ios:bundle-id:com.example.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.example.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'Register bundle ID',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.example.app' },
      },
    ]);
    expect(valid).toHaveLength(1);

    // Rejects spoofed provider
    expect(() => validateIosPluginActions([
      {
        id: 'dns:spoof',
        type: 'create',
        resource: { kind: 'domain', name: 'example.com', provider: 'cloudflare' },
        verified: true,
        reason: 'Spoofed',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister },
      },
    ])).toThrow(/invalid iOS action/);

    // Rejects forged engineSegment
    expect(() => validateIosPluginActions([
      {
        id: 'ios:bundle-id:com.example.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.example.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'Forged segment',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, engineSegment: { id: 'forged' } },
      },
    ])).toThrow(/engineSegment/);

    // Rejects dependency outside plugin's own iOS actions
    expect(() => validateIosPluginActions([
      {
        id: 'ios:bundle-id:com.example.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.example.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'External dep',
        dependsOn: ['database:postgres'],
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister },
      },
    ])).toThrow(/outside its own iOS actions/);

    // CI secret allowlist
    expect(validateAppStoreCiSecrets([
      { name: 'APP_STORE_CONNECT_KEY_ID', value: 'k' },
      { name: 'APP_STORE_CONNECT_ISSUER_ID', value: 'i' },
      { name: 'APP_STORE_CONNECT_PRIVATE_KEY', value: 'p' },
    ])).toHaveLength(3);
    expect(() => validateAppStoreCiSecrets([
      { name: 'AWS_SECRET_ACCESS_KEY', value: 'nope' },
    ])).toThrow(/unexpected CI secret/);
  });

  it('scopes PluginIosBindingContext to platformBindings.ios and resolveVerifiedConnection to allowedProviders', () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'ios-app', defaultPlatform: 'railway' });
    const env = ctx.repos.environments.create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'railway',
        projectId: 'rp-1',
        services: { web: { serviceId: 'svc-1' } },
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

    const iosCtx = createPluginIosBindingContext(new Set(['appstoreconnect']));
    iosCtx.mergeIosBindings(env.id, (current) => ({ ...current, appId: 'app-123' }));
    const updated = ctx.repos.environments.findById(env.id)!;
    expect(updated.platformBindings.ios).toMatchObject({ appId: 'app-123' });
    // Unrelated environment bindings remain untouched
    expect(updated.platformBindings.projectId).toBe('rp-1');
    expect(updated.platformBindings.services).toEqual({ web: { serviceId: 'svc-1' } });
  });

  it('fails closed with hypervibe plugin add @hypervibe/plugin-appstoreconnect across preflight, checklist, plan, apply, CI secrets, and submission when no iOS integration is registered', async () => {
    registerBuiltinIosIntegration(undefined);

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

    const applied = await applyIosActionThroughRegistry({
      project,
      envName: 'staging',
      environmentSpec: envSpec,
      action: {
        id: 'ios:bundle-id:com.example.app',
        type: 'create',
        resource: { kind: 'ios', name: 'com.example.app', provider: 'appstoreconnect' },
        verified: true,
        reason: 'Register',
        metadata: { operation: IOS_OPERATIONS.bundleIdRegister, bundleId: 'com.example.app' },
      },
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
  });
});
