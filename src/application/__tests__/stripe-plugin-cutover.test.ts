import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { STRIPE_PLUGIN_PACKAGE } from '../../domain/plan/stripe-plugin.contract.js';
import { parseSecretRef } from '../../domain/ports/secretmanager.port.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { secretManagerRegistry } from '../../domain/registry/secretmanager.registry.js';
import {
  getActiveStripeIntegration,
  hasActiveStripeIntegration,
  resolveStripeTransportThroughRegistry,
} from '../../domain/registry/stripe-integration.registry.js';
import { getConnectionGuidance } from '../../domain/services/connection-guidance.js';
import { resolveSecretValueRef } from '../../domain/services/secret-value-ref.js';
import { SecretResolver } from '../../domain/services/secret.resolver.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import {
  installPlugin,
  loadConfiguredPlugins,
  removePlugin,
  resetPlugins,
} from '../../plugin/index.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import '../providers.js';

const STRIPE_PLUGIN_DIR = path.resolve(process.cwd(), 'plugins/stripe');
let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-stripe-cutover-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(tempDir, 'state.db')).migrate();
  resetPlugins();
});

afterEach(() => {
  resetPlugins();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function flattenedCatalogProviders(result: { data?: unknown }): string[] {
  const groups = (result.data as { availableProviders?: Record<string, Array<{ name: string }>> } | undefined)?.availableProviders ?? {};
  return Object.values(groups).flat().map((entry) => entry.name);
}

describe('Stripe opt-in plugin cutover (PR 3)', () => {
  it('starts core with zero built-in Stripe or Stripe Projects registrations and fails closed on stripe-projects:// imports and delegated secrets', async () => {
    expect(providerRegistry.has('stripe')).toBe(false);
    expect(secretManagerRegistry.has('stripe-projects')).toBe(false);
    expect(getConnectionGuidance('stripe')).toBeUndefined();
    expect(getConnectionGuidance('stripe-projects')).toBeUndefined();
    expect(hasActiveStripeIntegration()).toBe(false);
    expect(getActiveStripeIntegration()).toBeUndefined();
    expect(parseSecretRef('stripe-projects://production/cloudflare/workers')).toBeNull();

    const ctx = createCommandContext();
    const registry = createCommandRegistry(ctx);
    const catalog = await registry.execute('hv_connections', {});
    expect(catalog.ok).toBe(true);
    const listed = flattenedCatalogProviders(catalog);
    expect(listed).toContain('cloudrun');
    expect(listed).toContain('aws-secrets');
    expect(listed).not.toContain('stripe');
    expect(listed).not.toContain('stripe-projects');

    const secretSources = await registry.execute('hv_secrets', {});
    expect(secretSources.ok).toBe(true);
    const sources = ((secretSources.data as { sources?: Array<{ source: string }> }).sources ?? []).map((s) => s.source);
    expect(sources).toContain('aws-secrets');
    expect(sources).not.toContain('stripe-projects');

    // Existing stripe-projects:// references in hv_connections credentialsRef fail closed with plugin install guidance.
    const refImport = await registry.execute('hv_connections', {
      provider: 'github',
      credentialsRef: 'stripe-projects://production/github/api#GITHUB_TOKEN',
      credentialsKey: 'apiToken',
    });
    expect(refImport).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        message: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
        details: { pluginMissing: true, package: STRIPE_PLUGIN_PACKAGE },
      },
    });

    // Existing stripe-projects:// references in delegated secretRefs (hv_plan) fail closed with plugin install guidance.
    await expect(resolveSecretValueRef('stripe-projects://production/app/api#API_KEY')).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      message: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    });

    const unregister = registerImperativeFixtureProvider('fixture-imperative');
    try {
      const project = ctx.repos.projects.create({ name: 'stripe-ref-upgrade', defaultPlatform: 'fixture-imperative' });
      new ProjectSpecRepository().insert(project.id, 1, projectSpecSchema.parse({
        version: 1,
        project: project.name,
        secrets: {
          API_KEY: { ownership: 'delegated', principal: 'ops', environments: ['staging'] },
        },
        environments: {
          staging: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: {} },
          },
        },
      }));
      const planWithStripeProjectsRef = await registry.execute('hv_plan', {
        project: project.name,
        env: 'staging',
        secretRefs: { API_KEY: 'stripe-projects://production/app/api#API_KEY' },
      });
      expect(planWithStripeProjectsRef).toMatchObject({
        ok: false,
        error: {
          code: 'UNSUPPORTED',
          message: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
          details: { pluginMissing: true, package: STRIPE_PLUGIN_PACKAGE },
        },
      });
    } finally {
      unregister();
    }
  });

  it('installs, reloads from persisted plugins.json after a clean restart, restores a saved Stripe connection, and revokes cleanly on removal', async () => {
    // Seed a pre-upgrade saved Stripe connection before installing the plugin.
    const ctx = createCommandContext();
    const savedConn = ctx.repos.connections.create({
      provider: 'stripe',
      scope: 'staging',
      credentialsEncrypted: ctx.secretStore.encryptObject({ secretKey: 'rk_test_persisted_upgrade_key' }),
    });
    ctx.repos.connections.updateStatus(savedConn.id, 'verified');

    const installed = await installPlugin(STRIPE_PLUGIN_DIR);
    expect(installed.name).toBe(STRIPE_PLUGIN_PACKAGE);

    // Simulate a fresh CLI/MCP process startup by clearing in-memory plugin state before loading from plugins.json.
    resetPlugins();
    expect(providerRegistry.has('stripe')).toBe(false);
    expect(secretManagerRegistry.has('stripe-projects')).toBe(false);
    expect(hasActiveStripeIntegration()).toBe(false);

    const loaded = await loadConfiguredPlugins();
    expect(loaded.failed).toEqual([]);
    expect(loaded.loaded.map((plugin) => plugin.name)).toContain(STRIPE_PLUGIN_PACKAGE);
    expect(providerRegistry.has('stripe')).toBe(true);
    expect(secretManagerRegistry.has('stripe-projects')).toBe(true);
    expect(hasActiveStripeIntegration()).toBe(true);
    expect(getActiveStripeIntegration()?.owner).toBe(STRIPE_PLUGIN_PACKAGE);
    expect(getConnectionGuidance('stripe')?.setupUrl).toBe('https://dashboard.stripe.com/apikeys');
    expect(getConnectionGuidance('stripe-projects')?.setupUrl).toBe('https://projects.dev/');
    expect(parseSecretRef('stripe-projects://production/cloudflare/workers#CLOUDFLARE_API_TOKEN')).toEqual({
      provider: 'stripe-projects',
      path: 'production/cloudflare/workers',
      key: 'CLOUDFLARE_API_TOKEN',
      version: undefined,
      raw: 'stripe-projects://production/cloudflare/workers#CLOUDFLARE_API_TOKEN',
    });

    // Previously saved Stripe connection becomes immediately usable after plugin reload.
    const resolvedTransport = await resolveStripeTransportThroughRegistry('staging', { verifiedOnly: true });
    expect('transport' in resolvedTransport).toBe(true);
    if (!('transport' in resolvedTransport)) throw new Error('expected Stripe transport after reload');
    expect(resolvedTransport.mode).toBe('sandbox');
    expect(resolvedTransport.transport.getRuntimeCredentials('sandbox')).toEqual({
      mode: 'sandbox',
      secretKey: 'rk_test_persisted_upgrade_key',
    });

    const registry = createCommandRegistry(ctx);
    const catalogAfterInstall = await registry.execute('hv_connections', {});
    expect(catalogAfterInstall.ok).toBe(true);
    const listedAfterInstall = flattenedCatalogProviders(catalogAfterInstall);
    expect(listedAfterInstall).toContain('stripe');
    expect(listedAfterInstall).toContain('stripe-projects');

    const describedStripe = await registry.execute('hv_connections', {
      provider: 'stripe',
      action: 'describe',
      scope: 'staging',
    });
    expect(describedStripe.ok).toBe(true);
    expect((describedStripe.data as { connectionSetup: { recommendedSetupUrl: string; credentialExample: string } }).connectionSetup).toMatchObject({
      recommendedSetupUrl: 'https://dashboard.stripe.com/apikeys',
      credentialExample: expect.stringContaining('scope="staging"'),
    });

    const describedProjects = await registry.execute('hv_connections', {
      provider: 'stripe-projects',
      action: 'describe',
    });
    expect(describedProjects.ok).toBe(true);
    expect((describedProjects.data as { connectionSetup: { recommendedSetupUrl: string } }).connectionSetup).toMatchObject({
      recommendedSetupUrl: 'https://projects.dev/',
    });

    // Removing the plugin immediately tears down both stripe and stripe-projects and fails closed again.
    expect((await removePlugin(STRIPE_PLUGIN_PACKAGE)).removed).toBe(true);
    expect(providerRegistry.has('stripe')).toBe(false);
    expect(secretManagerRegistry.has('stripe-projects')).toBe(false);
    expect(hasActiveStripeIntegration()).toBe(false);
    expect(parseSecretRef('stripe-projects://production/cloudflare/workers')).toBeNull();

    const afterRemoveDescribe = await registry.execute('hv_connections', {
      provider: 'stripe',
      action: 'describe',
    });
    expect(afterRemoveDescribe).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        details: { pluginMissing: true, package: STRIPE_PLUGIN_PACKAGE },
      },
    });
    expect(await new SecretResolver().resolveSecret('stripe-projects://production/cloudflare/workers')).toEqual({
      error: expect.stringContaining(`hypervibe plugin add ${STRIPE_PLUGIN_PACKAGE}`),
    });
  });
});
