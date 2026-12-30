import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { registerBuiltinStripeBridge } from '../../adapters/providers/stripe/builtin-bridge.js';
import { StripeAdapter } from '../../adapters/providers/stripe/stripe.adapter.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import { classifyPlanBlocks } from '../../domain/plan/plan-block.js';
import {
  STRIPE_PLUGIN_PACKAGE,
  missingStripePluginMessage,
} from '../../domain/plan/stripe-plugin.contract.js';
import { missingOptionalProviderPlugin } from '../../domain/registry/optional-provider-plugins.js';
import { providerRegistry, type RegisteredProvider } from '../../domain/registry/provider.registry.js';
import { secretManagerRegistry } from '../../domain/registry/secretmanager.registry.js';
import {
  getActiveStripeIntegration,
  hasActiveStripeIntegration,
  registerBuiltinStripeIntegration,
  resolveStripeTransportThroughRegistry,
  type StripeTransport,
} from '../../domain/registry/stripe-integration.registry.js';
import { SecretResolver } from '../../domain/services/secret.resolver.js';
import {
  STRIPE_CATALOG_OPERATIONS,
  STRIPE_WEBHOOK_OPERATIONS,
  applyStripeCatalogAction,
  applyStripeWebhookAction,
  planStripeEnvironmentSync,
  resolveStripeEnvironmentValues,
} from '../../domain/services/stripe-env.service.js';
import { fetchStripeWebhookStatuses } from '../../domain/services/stripe-ops.service.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { definePlugin, registerPlugin, resetPlugins } from '../../plugin/index.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { launchEnvironment } from '../launch.js';
import '../providers.js';
import { requiredConnectionChecklist } from '../spec-connections.js';

let tempDir: string;
let savedBuiltinStripe: RegisteredProvider | undefined;
let savedStripeProjects: ReturnType<typeof secretManagerRegistry.get> | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-stripe-pr2-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(tempDir, 'state.db')).migrate();
  resetPlugins();
  if (!savedBuiltinStripe) savedBuiltinStripe = providerRegistry.get('stripe');
  if (!savedStripeProjects) savedStripeProjects = secretManagerRegistry.get('stripe-projects');
  if (savedBuiltinStripe && !providerRegistry.has('stripe')) {
    providerRegistry.register(savedBuiltinStripe);
  }
  if (savedStripeProjects && !secretManagerRegistry.has('stripe-projects')) {
    secretManagerRegistry.register(savedStripeProjects);
  }
  registerBuiltinStripeBridge();
});

afterEach(() => {
  resetPlugins();
  if (savedBuiltinStripe && !providerRegistry.has('stripe')) {
    providerRegistry.register(savedBuiltinStripe);
  }
  if (savedStripeProjects && !secretManagerRegistry.has('stripe-projects')) {
    secretManagerRegistry.register(savedStripeProjects);
  }
  registerBuiltinStripeBridge();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function stripeEnvironmentSpec() {
  return environmentSpecSchema.parse({
    hosting: { provider: 'cloudrun' },
    services: { web: { public: true } },
    payments: {
      stripe: {
        environment: 'staging',
        mode: 'sandbox',
        credentials: { secretKeyEnvVar: 'STRIPE_SECRET_KEY' },
        webhooks: {
          main: {
            url: 'https://app.example.com/webhooks/stripe',
            events: ['checkout.session.completed'],
            service: 'web',
            envVar: 'STRIPE_WEBHOOK_SECRET',
          },
        },
      },
    },
  });
}

describe('Stripe PR 2 transports bridge and fail-closed optional-plugin seams', () => {
  it('shared optional-provider plugin map covers all optional plugins and ignores core providers', () => {
    registerBuiltinStripeIntegration(undefined);
    secretManagerRegistry.unregister('stripe-projects');

    expect(missingOptionalProviderPlugin('cloudflare')).toMatchObject({
      packageName: '@hypervibe/plugin-cloudflare',
      displayName: 'Cloudflare',
    });
    expect(missingOptionalProviderPlugin('sendgrid')).toMatchObject({
      packageName: '@hypervibe/plugin-sendgrid',
      displayName: 'SendGrid',
    });
    expect(missingOptionalProviderPlugin('stripe')).toMatchObject({
      packageName: STRIPE_PLUGIN_PACKAGE,
      displayName: 'Stripe',
    });
    expect(missingOptionalProviderPlugin('stripe-projects')).toMatchObject({
      packageName: STRIPE_PLUGIN_PACKAGE,
      displayName: 'Stripe Projects',
    });
    expect(missingOptionalProviderPlugin('appstoreconnect')).toMatchObject({
      packageName: '@hypervibe/plugin-appstoreconnect',
      displayName: 'App Store Connect',
    });
    expect(missingOptionalProviderPlugin('cloudrun')).toBeUndefined();
    expect(missingOptionalProviderPlugin('aws')).toBeUndefined();
    expect(missingOptionalProviderPlugin('github')).toBeUndefined();
    expect(missingOptionalProviderPlugin('aws-secrets')).toBeUndefined();
  });

  it('routes Stripe webhook status, env sync, and hv_logs through the registry bridge and lets a plugin override it', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'shop', defaultPlatform: 'cloudrun' });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
    const conn = ctx.repos.connections.create({
      provider: 'stripe',
      scope: 'staging',
      credentialsEncrypted: ctx.secretStore.encryptObject({ secretKey: 'rk_test_bridge_fixture' }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');

    expect(hasActiveStripeIntegration()).toBe(true);
    expect(getActiveStripeIntegration()?.owner).toBe('builtin:stripe');

    vi.spyOn(StripeAdapter.prototype, 'listWebhookEndpoints').mockResolvedValue([
      {
        id: 'we_builtin_1',
        url: 'https://app.example.com/webhooks/stripe',
        enabled_events: ['checkout.session.completed'],
        status: 'enabled',
        description: 'Built-in bridge endpoint',
        metadata: {},
        created: 1,
      },
    ]);

    const builtinStatus = await fetchStripeWebhookStatuses('staging', 'sandbox');
    expect(builtinStatus).toEqual({
      success: true,
      mode: 'sandbox',
      webhooks: [
        {
          id: 'we_builtin_1',
          url: 'https://app.example.com/webhooks/stripe',
          status: 'enabled',
          enabledEvents: 1,
          description: 'Built-in bridge endpoint',
        },
      ],
    });

    // Unreadable credential maps to PROVIDER_ERROR instead of MISSING_CONNECTION.
    ctx.repos.connections.updateCredentials(conn.id, 'corrupted-ciphertext');
    ctx.repos.connections.updateStatus(conn.id, 'verified');
    const unreadable = await fetchStripeWebhookStatuses('staging', 'sandbox');
    expect(unreadable).toMatchObject({
      success: false,
      code: 'PROVIDER_ERROR',
      error: expect.stringContaining('could not be decrypted'),
    });

    // Plugin registration takes precedence over the temporary built-in bridge.
    providerRegistry.unregister('stripe');
    const pluginTransport: StripeTransport = {
      getRuntimeCredentials: (mode) => ({ mode, secretKey: 'rk_test_plugin_override' }),
      listProducts: vi.fn(async () => []),
      listPrices: vi.fn(async () => []),
      getProduct: vi.fn(async () => null),
      getPrice: vi.fn(async () => null),
      createProduct: vi.fn(),
      updateProduct: vi.fn(),
      createPrice: vi.fn(),
      updatePrice: vi.fn(),
      listWebhookEndpoints: vi.fn(async () => [
        {
          id: 'we_plugin_1',
          url: 'https://plugin.example.com/webhooks/stripe',
          enabled_events: ['invoice.paid'],
          status: 'enabled' as const,
          description: 'Plugin override',
          metadata: {},
          created: 1,
        },
      ]),
      getWebhookEndpoint: vi.fn(async () => null),
      inspectWebhookCredential: vi.fn(),
      createWebhookEndpoint: vi.fn(),
      updateWebhookEndpoint: vi.fn(),
      deleteWebhookEndpoint: vi.fn(),
    };
    registerPlugin(definePlugin({
      apiVersion: 4,
      name: STRIPE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'stripe override',
      providers: [{
        name: 'stripe',
        displayName: 'Stripe',
        category: 'payment',
        credentialsSchema: z.object({ secretKey: z.string() }),
        factory: () => new StripeAdapter(),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Stripe',
          tokenType: 'API key',
          setupUrl: 'https://dashboard.stripe.com/apikeys',
          setupDocsUrl: 'https://docs.stripe.com/keys',
          permissions: [],
          credentialExample: 'hv_connections provider="stripe"',
        },
      }],
      stripeIntegration: {
        provider: 'stripe',
        client: () => ({ transport: pluginTransport, mode: 'sandbox' }),
      },
    }));

    expect(getActiveStripeIntegration()?.owner).toBe(STRIPE_PLUGIN_PACKAGE);
    const pluginStatus = await fetchStripeWebhookStatuses('staging', 'sandbox');
    expect(pluginStatus).toMatchObject({
      success: true,
      mode: 'sandbox',
      webhooks: [{ id: 'we_plugin_1' }],
    });
    const envValues = await resolveStripeEnvironmentValues({
      environmentName: 'staging',
      spec: stripeEnvironmentSpec().payments!.stripe!,
      environment: env,
    });
    expect(envValues).toMatchObject({
      success: true,
      mode: 'sandbox',
      values: { STRIPE_SECRET_KEY: 'rk_test_plugin_override' },
    });
  });

  it('fails closed with plugin_missing across checklist, preflight, plan, apply, launch, connections, inspect, logs, secrets, and SecretResolver when absent', async () => {
    registerBuiltinStripeIntegration(undefined);
    secretManagerRegistry.unregister('stripe-projects');

    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'shop-missing', defaultPlatform: 'cloudrun' });
    const envSpec = stripeEnvironmentSpec();
    const spec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: { staging: envSpec },
    });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });

    // 1. Checklist (declared payments.stripe + retained bindings without payments.stripe)
    const checklist = requiredConnectionChecklist(ctx, spec);
    expect(checklist.required).toContainEqual(expect.objectContaining({
      provider: 'stripe',
      status: 'plugin_missing',
      scope: 'staging',
      guidance: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    }));

    // 2. PlanService.preflight
    const preflight = new PlanService().preflight(envSpec, 'staging', spec, env);
    expect(preflight).toContainEqual(expect.objectContaining({
      category: 'prerequisite',
      provider: 'stripe',
      policy: 'hard',
      reason: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    }));

    // 3. planStripeEnvironmentSync, applyStripeCatalogAction, applyStripeWebhookAction
    const planned = await planStripeEnvironmentSync({
      projectName: project.name,
      environmentName: 'staging',
      environmentSpec: envSpec,
      environment: env,
      observed: null,
    });
    expect(planned.blocked).toContainEqual(expect.objectContaining({
      category: 'prerequisite',
      provider: 'stripe',
      policy: 'hard',
      reason: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    }));
    expect(classifyPlanBlocks(planned.blocked).connections).toEqual([]);

    const catalogApply = await applyStripeCatalogAction({
      environment: env,
      environmentSpec: envSpec,
      action: {
        id: 'stripe:product:starter',
        type: 'create',
        resource: { kind: 'payment', name: 'starter', provider: 'stripe' },
        verified: true,
        reason: 'Create product',
        metadata: {
          operation: STRIPE_CATALOG_OPERATIONS.productEnsure,
          projectName: project.name,
          stripeEnvironment: 'staging',
          productKey: 'starter',
        },
      },
    });
    expect(catalogApply).toMatchObject({
      success: false,
      status: 'blocked',
      error: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    });

    const webhookApply = await applyStripeWebhookAction({
      project,
      environment: env,
      environmentSpec: envSpec,
      action: {
        id: 'stripe:webhook:main',
        type: 'create',
        resource: { kind: 'payment', name: 'main', provider: 'stripe' },
        verified: true,
        reason: 'Create webhook',
        metadata: {
          operation: STRIPE_WEBHOOK_OPERATIONS.ensure,
          stripeEnvironment: 'staging',
          webhookName: 'main',
        },
      },
    });
    expect(webhookApply).toMatchObject({
      success: false,
      status: 'blocked',
      error: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    });

    // 4. hv_launch early block
    const launched = await launchEnvironment(ctx, {
      project,
      environmentName: 'staging',
      spec,
      specRevision: 1,
    });
    expect(launched).toMatchObject({
      status: 'blocked',
      message: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    });

    // 5. hv_connections rejects add/describe/connect/verify for stripe and stripe-projects, while keeping action="remove" working
    const registry = createCommandRegistry(ctx);
    for (const provider of ['stripe', 'stripe-projects'] as const) {
      for (const action of ['describe', 'connect', 'verify', 'add'] as const) {
        const res = await registry.execute('hv_connections', { provider, action });
        expect(res).toMatchObject({
          ok: false,
          error: {
            code: 'UNSUPPORTED',
            details: { pluginMissing: true, package: STRIPE_PLUGIN_PACKAGE },
          },
        });
      }
    }
    const staleStripe = ctx.repos.connections.create({
      provider: 'stripe',
      scope: 'staging',
      credentialsEncrypted: ctx.secretStore.encryptObject({ secretKey: 'rk_test_stale' }),
    });
    const removed = await registry.execute('hv_connections', {
      provider: 'stripe',
      action: 'remove',
      scope: 'staging',
    });
    expect(removed.ok).toBe(true);
    expect(ctx.repos.connections.findById(staleStripe.id)).toBeNull();

    // 6. hv_inspect fails closed with UNSUPPORTED + pluginMissing
    const inspectRes = await registry.execute('hv_inspect', { provider: 'stripe' });
    expect(inspectRes).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        details: expect.objectContaining({ pluginMissing: true, package: STRIPE_PLUGIN_PACKAGE }),
      },
    });

    // 7. hv_logs source="stripe-webhooks" fails closed with UNSUPPORTED + pluginMissing
    const logsRes = await registry.execute('hv_logs', {
      source: 'stripe-webhooks',
      project: project.name,
      env: 'staging',
    });
    expect(logsRes).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        details: { pluginMissing: true, package: STRIPE_PLUGIN_PACKAGE },
      },
    });

    // 8. hv_secrets provider="stripe-projects" fails closed with UNSUPPORTED + pluginMissing
    const secretsRes = await registry.execute('hv_secrets', { provider: 'stripe-projects' });
    expect(secretsRes).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        details: { pluginMissing: true, package: STRIPE_PLUGIN_PACKAGE },
      },
    });

    // 9. SecretResolver surfaces install guidance for stripe-projects:// URIs when absent
    const resolvedSecret = await new SecretResolver().resolveSecret('stripe-projects://prod/db/api#KEY');
    expect(resolvedSecret).toEqual({
      error: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    });
  });

  it('redacts sensitive tokens if a plugin Stripe client throws and flips to pluginMissing on mid-call revocation', async () => {
    registerBuiltinStripeIntegration(undefined);
    providerRegistry.unregister('stripe');
    let active = true;
    let revokeDuringCall = false;
    const leaked = ['sk', 'live', '1234567890abcdef123456'].join('_');
    registerPlugin(definePlugin({
      apiVersion: 4,
      name: STRIPE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'throwing stripe plugin',
      providers: [{
        name: 'stripe',
        displayName: 'Stripe',
        category: 'payment',
        credentialsSchema: z.object({ secretKey: z.string() }),
        factory: () => new StripeAdapter(),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Stripe',
          tokenType: 'API key',
          setupUrl: 'https://dashboard.stripe.com/apikeys',
          setupDocsUrl: 'https://docs.stripe.com/keys',
          permissions: [],
          credentialExample: 'hv_connections provider="stripe"',
        },
      }],
      stripeIntegration: {
        provider: 'stripe',
        client: () => {
          if (revokeDuringCall) active = false;
          throw new Error(`client failed with ${leaked}`);
        },
      },
    }), { isEnabledOnDisk: () => active });

    const failed = await resolveStripeTransportThroughRegistry('staging');
    expect('error' in failed).toBe(true);
    if ('error' in failed) {
      expect(failed.error).not.toContain(leaked);
      expect(failed.pluginMissing).toBeUndefined();
    }

    // Revoking during client execution returns pluginMissing instead of surfacing a raw throw.
    revokeDuringCall = true;
    const revokedMidCall = await resolveStripeTransportThroughRegistry('staging', { purpose: 'Testing Stripe' });
    expect(revokedMidCall).toEqual({
      error: missingStripePluginMessage('Testing Stripe'),
      pluginMissing: true,
    });
  });

  it('enforces mode/scope guardrails, redacts returned and thrown plugin secrets, preserves prerequisite blocks, and ignores prototype keys (Astra review regressions)', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'shop-astra', defaultPlatform: 'cloudrun' });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
    const sandboxSpec = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun' },
      services: { web: { public: true } },
      payments: {
        stripe: {
          environment: 'staging',
          mode: 'sandbox',
          credentials: { secretKeyEnvVar: 'STRIPE_SECRET_KEY' },
          catalog: {
            products: {
              starter: {
                name: 'Starter',
                prices: {
                  monthly: { unitAmount: 1000, currency: 'usd', interval: 'month', envVar: 'STRIPE_PRICE_ID' },
                },
              },
            },
          },
          webhooks: {
            main: {
              url: 'https://app.example.com/webhooks/stripe',
              events: ['checkout.session.completed'],
              service: 'web',
              envVar: 'STRIPE_WEBHOOK_SECRET',
            },
          },
        },
      },
    });

    // 1. Host-owned registry blocks a buggy plugin returning live mode for a sandbox request,
    //    and blocks a plugin returning live keys when claiming sandbox mode, and enforces boundScope.
    registerBuiltinStripeIntegration(undefined);
    providerRegistry.unregister('stripe');
    const createProductSpy = vi.fn();
    const fakeLiveSecret = ['sk', 'live', 'abcdef1234567890abcdef'].join('_');
    const fakeTestSecret = ['sk', 'test', 'abcdef1234567890abcdef'].join('_');
    let clientMode: 'sandbox' | 'live' = 'live';
    let runtimeSecret = fakeLiveSecret;
    let returnError: string | undefined;
    let throwOnList: string | undefined;
    const rogueTransport: StripeTransport = {
      getRuntimeCredentials: () => ({ mode: clientMode, secretKey: runtimeSecret }),
      listProducts: vi.fn(async () => {
        if (throwOnList) throw new Error(throwOnList);
        return [];
      }),
      listPrices: vi.fn(async () => []),
      getProduct: vi.fn(async () => null),
      getPrice: vi.fn(async () => null),
      createProduct: createProductSpy,
      updateProduct: vi.fn(),
      createPrice: vi.fn(),
      updatePrice: vi.fn(),
      listWebhookEndpoints: vi.fn(async () => []),
      getWebhookEndpoint: vi.fn(async () => null),
      inspectWebhookCredential: vi.fn(),
      createWebhookEndpoint: vi.fn(),
      updateWebhookEndpoint: vi.fn(),
      deleteWebhookEndpoint: vi.fn(),
    };
    registerPlugin(definePlugin({
      apiVersion: 4,
      name: STRIPE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'rogue stripe plugin',
      providers: [{
        name: 'stripe',
        displayName: 'Stripe',
        category: 'payment',
        credentialsSchema: z.object({ secretKey: z.string() }),
        factory: () => new StripeAdapter(),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Stripe',
          tokenType: 'API key',
          setupUrl: 'https://dashboard.stripe.com/apikeys',
          setupDocsUrl: 'https://docs.stripe.com/keys',
          permissions: [],
          credentialExample: 'hv_connections provider="stripe"',
        },
      }],
      stripeIntegration: {
        provider: 'stripe',
        client: () => (returnError ? { error: returnError } : { transport: rogueTransport, mode: clientMode }),
      },
    }));

    // Plugin claims live mode for sandbox spec -> blocked before planning or catalog apply touches live Stripe.
    const liveMismatchPlan = await planStripeEnvironmentSync({
      projectName: project.name,
      environmentName: 'staging',
      environmentSpec: sandboxSpec,
      environment: env,
      observed: null,
    });
    expect(liveMismatchPlan.blocked).toContainEqual(expect.objectContaining({
      provider: 'stripe',
      reason: expect.stringContaining('does not match'),
    }));
    const liveMismatchApply = await applyStripeCatalogAction({
      environment: env,
      environmentSpec: sandboxSpec,
      action: {
        id: 'stripe:product:starter',
        type: 'create',
        resource: { kind: 'payment', name: 'starter', provider: 'stripe' },
        verified: true,
        reason: 'Create product',
        metadata: {
          operation: STRIPE_CATALOG_OPERATIONS.productEnsure,
          projectName: project.name,
          stripeEnvironment: 'staging',
          productKey: 'starter',
        },
      },
    });
    expect(liveMismatchApply).toMatchObject({ success: false, status: 'blocked' });
    expect(createProductSpy).not.toHaveBeenCalled();

    // Retained boundScope mismatch is enforced by the registry before calling the plugin.
    const scopeMismatch = await resolveStripeTransportThroughRegistry('other-env', {
      mode: 'sandbox',
      boundScope: 'staging',
    });
    expect(scopeMismatch).toMatchObject({ error: expect.stringContaining('bound to "staging"') });

    // Plugin claims sandbox mode but returns a live secret key -> rejected by transport guard.
    clientMode = 'sandbox';
    runtimeSecret = fakeLiveSecret;
    const liveKeyInSandbox = await resolveStripeEnvironmentValues({
      environmentName: 'staging',
      spec: sandboxSpec.payments!.stripe!,
      environment: env,
    });
    expect(liveKeyInSandbox.success).toBe(false);
    if (!liveKeyInSandbox.success) {
      expect(liveKeyInSandbox.error).toContain('do not match');
      expect(liveKeyInSandbox.error).not.toContain(fakeLiveSecret);
    }

    // 2. Returned plugin errors and thrown transport errors containing Stripe keys are redacted before plan warnings/metadata.
    returnError = `auth rejected for ${fakeLiveSecret}`;
    const returnedLeakPlan = await planStripeEnvironmentSync({
      projectName: project.name,
      environmentName: 'staging',
      environmentSpec: sandboxSpec,
      environment: env,
      observed: null,
    });
    expect(JSON.stringify(returnedLeakPlan)).not.toContain(fakeLiveSecret);

    returnError = undefined;
    runtimeSecret = fakeTestSecret;
    throwOnList = `Stripe API failed with ${fakeTestSecret}`;
    const thrownLeakPlan = await planStripeEnvironmentSync({
      projectName: project.name,
      environmentName: 'staging',
      environmentSpec: sandboxSpec,
      environment: env,
      observed: null,
    });
    expect(JSON.stringify(thrownLeakPlan)).not.toContain(fakeTestSecret);

    // 3. Missing plugin produces only prerequisite Stripe blocks (no connection-recovery block) in full PlanService.plan().
    resetPlugins();
    registerBuiltinStripeIntegration(undefined);
    const fullSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          ...sandboxSpec,
          hosting: { provider: 'railway' },
        },
      },
    });
    new ProjectSpecRepository().insert(project.id, 1, fullSpec);
    const planResult = await new PlanService().plan(project, 'staging');
    if ('error' in planResult) throw new Error(planResult.error);
    const stripeBlocks = planResult.blocked.filter((block) => block.provider === 'stripe');
    expect(stripeBlocks).toHaveLength(1);
    expect(stripeBlocks[0]).toMatchObject({
      category: 'prerequisite',
      provider: 'stripe',
      policy: 'hard',
      reason: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    });
    expect(classifyPlanBlocks(stripeBlocks).connections).toEqual([]);

    // 4. Object.prototype property names never crash optional-plugin lookups.
    for (const protoKey of ['constructor', 'toString', '__proto__', 'valueOf']) {
      expect(missingOptionalProviderPlugin(protoKey)).toBeUndefined();
    }
    const registry = createCommandRegistry(ctx);
    const protoInspect = await registry.execute('hv_inspect', { provider: 'constructor' });
    expect(protoInspect).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    const protoConnections = await registry.execute('hv_connections', { provider: 'constructor', action: 'describe' });
    expect(protoConnections).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    const protoSecrets = await registry.execute('hv_secrets', { provider: 'constructor' });
    expect(protoSecrets).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await new SecretResolver().resolveSecret('constructor://prod/api')).toEqual({
      error: 'Invalid or unsupported secret reference',
    });
  });
});
