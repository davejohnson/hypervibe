import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { StripeAdapter } from '../../adapters/providers/stripe/stripe.adapter.js';
import { registerBuiltinStripeBridge } from '../../adapters/providers/stripe/builtin-bridge.js';
import {
  STRIPE_PLUGIN_PACKAGE,
  environmentUsesStripe,
  missingStripePluginMessage,
  specUsesStripe,
  stripeApiKeyMode,
  stripeUsageReasonsForEnvironment,
} from '../../domain/plan/stripe-plugin.contract.js';
import { parseSecretRef } from '../../domain/ports/secretmanager.port.js';
import { providerRegistry, type RegisteredProvider } from '../../domain/registry/provider.registry.js';
import { secretManagerRegistry } from '../../domain/registry/secretmanager.registry.js';
import {
  getActiveStripeIntegration,
  hasActiveStripeIntegration,
  registerBuiltinStripeIntegration,
  resolveStripeTransportThroughRegistry,
  type StripeTransport,
} from '../../domain/registry/stripe-integration.registry.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import {
  PLUGIN_SDK,
  createPluginReadContext,
  createStandalonePluginReadContext,
  definePlugin,
  registerPlugin,
  resetPlugins,
  unregisterPlugin,
} from '../../plugin/index.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import '../providers.js';
import { requiredConnectionChecklist } from '../spec-connections.js';
import { saveConnection, verifyConnection } from '../../domain/services/connection-ops.service.js';
import { SecretResolver } from '../../domain/services/secret.resolver.js';

let tempDir: string;
let savedBuiltinStripe: RegisteredProvider | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-stripe-pr1-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(tempDir, 'state.db')).migrate();
  resetPlugins();
  registerBuiltinStripeIntegration(undefined);
  if (!savedBuiltinStripe) savedBuiltinStripe = providerRegistry.get('stripe');
  if (savedBuiltinStripe && !providerRegistry.has('stripe')) {
    providerRegistry.register(savedBuiltinStripe);
  }
});

afterEach(() => {
  resetPlugins();
  registerBuiltinStripeBridge();
  if (savedBuiltinStripe && !providerRegistry.has('stripe')) {
    providerRegistry.register(savedBuiltinStripe);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Stripe PR 1 contract, shared plugin primitives, and Plugin API v4 hooks', () => {
  it('provides shared case-preserving resolveConnection and SDK redaction helpers for all plugins', () => {
    const ctx = createCommandContext();
    const upper = ctx.repos.connections.create({
      provider: 'stripe',
      scope: 'Acme/Prod',
      credentialsEncrypted: ctx.secretStore.encryptObject({ secretKey: 'rk_live_upper_secret_key_1234' }),
    });
    ctx.repos.connections.updateStatus(upper.id, 'verified');
    const lower = ctx.repos.connections.create({
      provider: 'stripe',
      scope: 'acme/prod',
      credentialsEncrypted: ctx.secretStore.encryptObject({ secretKey: 'rk_live_lower_secret_key_1234' }),
    });
    ctx.repos.connections.updateStatus(lower.id, 'verified');

    for (const readCtx of [
      createPluginReadContext(ctx, new Set(['stripe'])),
      createStandalonePluginReadContext(new Set(['stripe'])),
    ]) {
      // Exact case-sensitive matching isolates mixed-case scopes.
      const lowerRes = readCtx.resolveConnection<{ secretKey: string }>('stripe', {
        scope: 'acme/prod',
        verifiedOnly: true,
      });
      expect(lowerRes.kind).toBe('ok');
      if (lowerRes.kind === 'ok') {
        expect(lowerRes.connection.id).toBe(lower.id);
        expect(lowerRes.credentials.secretKey).toBe('rk_live_lower_secret_key_1234');
      }

      const upperRes = readCtx.resolveConnection<{ secretKey: string }>('stripe', {
        scopeHints: ['Acme/Prod', 'fallback'],
        verifiedOnly: true,
      });
      expect(upperRes.kind).toBe('ok');
      if (upperRes.kind === 'ok') {
        expect(upperRes.connection.id).toBe(upper.id);
        expect(upperRes.credentials.secretKey).toBe('rk_live_upper_secret_key_1234');
        // onCredentialRejected marks the connection failed.
        expect(upperRes.onCredentialRejected()).toBe(true);
      }

      const afterReject = readCtx.resolveConnection<{ secretKey: string }>('stripe', {
        scope: 'Acme/Prod',
        verifiedOnly: true,
      });
      expect(afterReject.kind).toBe('unverified');
      ctx.repos.connections.updateStatus(upper.id, 'verified');

      // Refuses undeclared provider access.
      expect(() => readCtx.resolveConnection('github')).toThrow('undeclared provider');
    }

    // Shared SDK redactors scrub both patterned tokens and exact values.
    const liveKeyCanary = ['sk', 'live', '1234567890abcdef1234'].join('_');
    expect(PLUGIN_SDK.redactSensitiveString?.(`token ${liveKeyCanary}`)).toBe('token [redacted]');
    expect(PLUGIN_SDK.redactExactValues?.('failed for my-secret-token', ['my-secret-token'])).toBe('failed for [redacted]');
  });

  it('registers generic plugin secretManagers on API v4, enables dynamic URI parsing, and revokes cleanly', async () => {
    // Rejects secretManagers on apiVersion < 4.
    expect(() => registerPlugin(definePlugin({
      apiVersion: 3,
      name: '@test/vault-v3',
      version: '0.1.0',
      description: 'invalid v3 secret manager',
      secretManagers: [{
        name: 'test-vault',
        displayName: 'Test Vault',
        credentialsSchema: z.object({ token: z.string() }),
        factory: () => ({
          name: 'test-vault',
          connect: async () => {},
          verify: async () => ({ success: true }),
          getSecret: async () => ({ value: 'secret' }),
          listSecrets: async () => [],
        }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Test Vault',
          tokenType: 'token',
          setupUrl: 'https://vault.example.test',
          setupDocsUrl: 'https://vault.example.test/docs',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="test-vault"',
        },
      }],
    }))).toThrow(/requires apiVersion 4/);

    // Rejects reserved URI schemes and existing secret managers.
    for (const badName of ['env', 'dotenv', 'file', 'aws-secrets']) {
      expect(() => registerPlugin(definePlugin({
        apiVersion: 4,
        name: `@test/bad-${badName}`,
        version: '0.1.0',
        description: 'bad secret manager name',
        secretManagers: [{
          name: badName,
          displayName: badName,
          credentialsSchema: z.object({}),
          factory: () => ({
            name: badName,
            connect: async () => {},
            verify: async () => ({ success: true }),
            getSecret: async () => ({ value: 'secret' }),
            listSecrets: async () => [],
          }),
          guidance: {
            setupMethod: 'native',
            displayName: badName,
            tokenType: 'native',
            permissions: ['read'],
            credentialExample: `hv_connections provider="${badName}"`,
          },
        }],
      }))).toThrow();
    }

    // Registers cleanly on API v4, enables parseSecretRef for custom scheme, and revokes on disk removal.
    let enabledOnDisk = true;
    registerPlugin(definePlugin({
      apiVersion: 4,
      name: '@test/vault-v4',
      version: '0.1.0',
      description: 'valid v4 secret manager',
      secretManagers: [{
        name: 'test-vault',
        displayName: 'Test Vault',
        credentialsSchema: z.object({ token: z.string().min(1) }),
        factory: () => ({
          name: 'test-vault',
          connect: async () => {},
          verify: async () => ({ success: true, identity: 'test-vault' }),
          getSecret: async (secretPath) => ({ value: `val:${secretPath}` }),
          listSecrets: async () => [],
        }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Test Vault',
          tokenType: 'token',
          setupUrl: 'https://vault.example.test',
          setupDocsUrl: 'https://vault.example.test/docs',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="test-vault"',
        },
      }],
    }), { isEnabledOnDisk: () => enabledOnDisk });

    expect(secretManagerRegistry.has('test-vault')).toBe(true);
    expect(parseSecretRef('test-vault://prod/db#PASSWORD')).toEqual({
      provider: 'test-vault',
      path: 'prod/db',
      key: 'PASSWORD',
      version: undefined,
      raw: 'test-vault://prod/db#PASSWORD',
    });

    const adapter = secretManagerRegistry.createAdapter('test-vault', { token: 'abc' });
    await expect(adapter.getSecret('prod/db')).resolves.toEqual({ value: 'val:prod/db' });

    // Simulate cross-process plugin removal: URI parsing MUST immediately reject BEFORE any registry call.
    enabledOnDisk = false;
    expect(parseSecretRef('test-vault://prod/db')).toBeNull();
    expect(() => adapter.getSecret('prod/db')).toThrow(/no longer active/);
    expect(secretManagerRegistry.has('test-vault')).toBe(false);
  });

  it('hardens plugin secret-manager redaction, hv_secrets discovery, scope precedence, revocation writes, and Stripe checklist parity (Astra review regressions)', async () => {
    const ctx = createCommandContext();

    // 1. Explicit scope takes precedence over fallback scopeHints, and exactScope avoids global fallback (OWASP A01).
    const globalConn = ctx.repos.connections.create({
      provider: 'stripe',
      scope: null,
      credentialsEncrypted: ctx.secretStore.encryptObject({ secretKey: 'rk_live_global_1234567890' }),
    });
    ctx.repos.connections.updateStatus(globalConn.id, 'verified');
    const prodConn = ctx.repos.connections.create({
      provider: 'stripe',
      scope: 'Production',
      credentialsEncrypted: ctx.secretStore.encryptObject({ secretKey: 'rk_live_prod_1234567890' }),
    });
    ctx.repos.connections.updateStatus(prodConn.id, 'verified');
    const previewConn = ctx.repos.connections.create({
      provider: 'stripe',
      scope: 'Preview',
      credentialsEncrypted: ctx.secretStore.encryptObject({ secretKey: 'rk_test_preview_1234567890' }),
    });
    ctx.repos.connections.updateStatus(previewConn.id, 'verified');

    let pluginActive = true;
    const readCtx = createStandalonePluginReadContext(new Set(['stripe']), () => pluginActive);
    const chosen = readCtx.resolveConnection<{ secretKey: string }>('stripe', {
      scope: 'Production',
      scopeHints: ['Preview'],
      verifiedOnly: true,
    });
    expect(chosen.kind).toBe('ok');
    if (chosen.kind === 'ok') {
      expect(chosen.connection.id).toBe(prodConn.id);
      // Revoking the plugin prevents onCredentialRejected from mutating connection status.
      pluginActive = false;
      expect(chosen.onCredentialRejected()).toBe(false);
      expect(ctx.repos.connections.findById(prodConn.id)?.status).toBe('verified');
    }
    const exactMissing = readCtx.resolveConnection('stripe', {
      scope: 'Unmatched',
      verifiedOnly: true,
      exactScope: true,
    });
    expect(exactMissing.kind).toBe('missing');

    // 2. Plugin secret managers redact echoing validator & lookup errors (OWASP A10), work through hv_secrets,
    //    and cannot mark connections verified if revoked while verification is in flight (OWASP A01).
    let vaultEnabled = true;
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => { releaseVerify = resolve; });
    registerPlugin(definePlugin({
      apiVersion: 4,
      name: '@test/echo-vault',
      version: '0.1.0',
      description: 'secret manager with echoing errors',
      secretManagers: [{
        name: 'echo-vault',
        displayName: 'Echo Vault',
        credentialsSchema: z.object({
          token: z.string().superRefine((val, issueCtx) => {
            if (!val.startsWith('ev_')) {
              issueCtx.addIssue({ code: z.ZodIssueCode.custom, message: `rejected bad token ${val}` });
            }
          }),
        }),
        factory: (creds) => {
          const { token } = creds as { token: string };
          return {
            name: 'echo-vault',
            connect: async () => {},
            verify: async () => {
              await verifyGate;
              return { success: true, identity: 'echo' };
            },
            getSecret: async (secretPath) => {
              if (secretPath === 'boom') throw new Error(`lookup failed with ${token}`);
              return { value: `resolved:${secretPath}` };
            },
            listSecrets: async () => [{ path: 'prod/api', keys: ['KEY'] }],
          };
        },
        guidance: {
          setupMethod: 'manual',
          displayName: 'Echo Vault',
          tokenType: 'token',
          setupUrl: 'https://vault.example.test',
          setupDocsUrl: 'https://vault.example.test/docs',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="echo-vault"',
        },
      }],
    }), { isEnabledOnDisk: () => vaultEnabled });

    // Custom Zod validator error must redact exact supplied secret.
    const invalidSave = await saveConnection('echo-vault', { token: 'leaked-validator-secret-999' });
    expect(invalidSave.success).toBe(false);
    expect(invalidSave.error).not.toContain('leaked-validator-secret-999');

    // Valid save + hv_secrets discovery & lookup + error redaction.
    const validSave = await saveConnection('echo-vault', { token: 'ev_live_secret_token_888' });
    expect(validSave.success).toBe(true);
    ctx.repos.connections.updateStatus(validSave.connection!.id, 'verified');

    const registry = createCommandRegistry(ctx);
    const sourcesRes = await registry.execute('hv_secrets', {});
    expect(sourcesRes.ok).toBe(true);
    expect((sourcesRes.data as { sources: Array<{ source: string }> }).sources.some((s) => s.source === 'echo-vault')).toBe(true);

    const listRes = await registry.execute('hv_secrets', { provider: 'echo-vault' });
    expect(listRes.ok).toBe(true);

    const lookupFail = await new SecretResolver().resolveSecret('echo-vault://boom');
    expect('error' in lookupFail).toBe(true);
    if ('error' in lookupFail) {
      expect(lookupFail.error).not.toContain('ev_live_secret_token_888');
    }

    // Revoking the plugin mid-verification prevents verifyConnection from marking the connection verified.
    ctx.repos.connections.updateStatus(validSave.connection!.id, 'pending');
    const pendingVerify = verifyConnection('echo-vault');
    vaultEnabled = false;
    releaseVerify();
    const verifyOutcome = await pendingVerify;
    expect(verifyOutcome.kind).toBe('changed');
    expect(ctx.repos.connections.findById(validSave.connection!.id)?.status).toBe('pending');

    // 3. Stripe checklist reflects retained bindings even when payments.stripe is removed, and flags sandbox/live mode mismatch.
    registerBuiltinStripeBridge();
    const stripeProj = ctx.repos.projects.create({ name: 'stripe-parity', defaultPlatform: 'cloudrun' });
    ctx.repos.environments.create({
      projectId: stripeProj.id,
      name: 'production',
      platformBindings: {
        payments: {
          stripe: {
            environment: 'Preview',
            mode: 'live',
            webhooks: { main: { endpointId: 'we_retained', url: 'https://app.example.com/wh', events: ['charge.succeeded'], service: 'web', envVar: 'STRIPE_WH' } },
          },
        },
      },
    });
    const removedPaymentsSpec = projectSpecSchema.parse({
      version: 1,
      project: stripeProj.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun' },
          services: { web: {} },
        },
      },
    });
    const parityChecklist = requiredConnectionChecklist(ctx, removedPaymentsSpec);
    const stripeItem = parityChecklist.required.find((entry) => entry.provider === 'stripe');
    expect(stripeItem).toMatchObject({
      provider: 'stripe',
      scope: 'Preview',
      status: 'unverified',
    });
    expect(stripeItem?.guidance).toContain('live');
  });

  it('registers stripeIntegration on API v4 with StripeAdapter, detects Stripe usage, and preserves checklist baseline', async () => {
    expect(stripeApiKeyMode('rk_test_abc')).toBe('sandbox');
    expect(stripeApiKeyMode('sk_live_abc')).toBe('live');
    expect(stripeApiKeyMode('pk_live_abc')).toBeNull();

    // Capability detector covers payments.stripe and persisted Stripe bindings, ignoring unrelated envs.
    const plainEnv = environmentSpecSchema.parse({ hosting: { provider: 'cloudrun' }, services: { web: {} } });
    expect(environmentUsesStripe(plainEnv)).toBe(false);

    const stripeEnv = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun' },
      services: { web: {} },
      payments: {
        stripe: {
          mode: 'sandbox',
          webhooks: { main: { url: 'https://app.example.com/webhooks/stripe', events: ['checkout.session.completed'], service: 'web', envVar: 'STRIPE_WEBHOOK_SECRET' } },
        },
      },
    });
    expect(stripeUsageReasonsForEnvironment(stripeEnv)).toEqual(['payments_config', 'webhooks']);
    expect(environmentUsesStripe(stripeEnv)).toBe(true);
    expect(environmentUsesStripe(plainEnv, {
      platformBindings: { payments: { stripe: { webhooks: { main: { endpointId: 'we_123' } } } } },
    })).toBe(true);

    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'stripe-baseline',
      environments: { production: stripeEnv },
    });
    expect(specUsesStripe(spec)).toBe(true);

    // Without an active Stripe integration, requiredConnectionChecklist fails closed with plugin_missing.
    const ctx = createCommandContext();
    expect(requiredConnectionChecklist(ctx, spec).required.find((entry) => entry.provider === 'stripe')).toMatchObject({
      provider: 'stripe',
      status: 'plugin_missing',
      scope: 'production',
    });

    // With the temporary built-in bridge active, requiredConnectionChecklist reports stripe connection requirement.
    registerBuiltinStripeBridge();
    expect(requiredConnectionChecklist(ctx, spec).required.find((entry) => entry.provider === 'stripe')).toMatchObject({
      provider: 'stripe',
      status: 'missing',
      scope: 'production',
    });
    registerBuiltinStripeIntegration(undefined);

    // Absent integration returns pluginMissing.
    expect(hasActiveStripeIntegration()).toBe(false);
    expect(await resolveStripeTransportThroughRegistry('production')).toEqual({
      error: missingStripePluginMessage('Stripe management'),
      pluginMissing: true,
    });

    // API v4 registration with real StripeAdapter implementing StripeTransport + live revocation.
    providerRegistry.unregister('stripe');
    let enabledOnDisk = true;
    const realAdapter: StripeTransport = new StripeAdapter();
    vi.spyOn(realAdapter, 'listWebhookEndpoints').mockResolvedValue([]);

    registerPlugin(definePlugin({
      apiVersion: 4,
      name: STRIPE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'test stripe v4 plugin',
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
        client: () => ({ transport: realAdapter, mode: 'sandbox' }),
      },
    }), { isEnabledOnDisk: () => enabledOnDisk });

    expect(hasActiveStripeIntegration()).toBe(true);
    expect(getActiveStripeIntegration()?.owner).toBe(STRIPE_PLUGIN_PACKAGE);
    const resolved = await resolveStripeTransportThroughRegistry('production');
    expect('transport' in resolved).toBe(true);
    if (!('transport' in resolved)) throw new Error('expected transport');
    await expect(resolved.transport.listWebhookEndpoints('sandbox')).resolves.toEqual([]);

    enabledOnDisk = false;
    expect(() => resolved.transport.listWebhookEndpoints('sandbox')).toThrow(/no longer active/);
    expect(hasActiveStripeIntegration()).toBe(false);
    expect(unregisterPlugin(STRIPE_PLUGIN_PACKAGE)).toBe(false);
  });
});
