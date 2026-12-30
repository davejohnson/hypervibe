import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { registerBuiltinCloudflareBridge } from '../../../adapters/providers/cloudflare/builtin-bridge.js';
import {
  CloudflareAdapter,
  RegistrarPurchaseRejected,
} from '../../../adapters/providers/cloudflare/cloudflare.adapter.js';
import { createCommandContext } from '../../../application/context.js';
import '../../../application/providers.js';
import {
  AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
  CLOUDFLARE_PLUGIN_PACKAGE,
  createCloudflareTransportRejection,
} from '../../plan/cloudflare-plugin.contract.js';
import {
  registerBuiltinCloudflareIntegration,
  type CloudflareRegistrarTransport,
} from '../../registry/cloudflare-integration.registry.js';
import { providerRegistry, type RegisteredProvider } from '../../registry/provider.registry.js';
import { environmentSpecSchema } from '../../spec/spec.schema.js';
import { definePlugin, registerPlugin, resetPlugins } from '../../../plugin/index.js';
import {
  applyCloudflareDomainRegistration,
  planCloudflareDomainRegistration,
} from '../domain-registration.service.js';

const ACCOUNT_ID = 'b'.repeat(32);

let directory: string;
let savedBuiltinProvider: RegisteredProvider | undefined;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-cf-registrar-bridge-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
  resetPlugins();
  if (!savedBuiltinProvider) savedBuiltinProvider = providerRegistry.get('cloudflare');
  if (savedBuiltinProvider && !providerRegistry.has('cloudflare')) {
    providerRegistry.register(savedBuiltinProvider);
  }
  registerBuiltinCloudflareBridge();
});

afterEach(() => {
  resetPlugins();
  if (savedBuiltinProvider && !providerRegistry.has('cloudflare')) {
    providerRegistry.register(savedBuiltinProvider);
  }
  registerBuiltinCloudflareBridge();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(directory, { recursive: true, force: true });
});

function suspendBuiltinCloudflare(): void {
  registerBuiltinCloudflareIntegration(undefined);
  if (providerRegistry.has('cloudflare')) providerRegistry.unregister('cloudflare');
}

function registrarEnvSpec(domain = 'example.com') {
  return environmentSpecSchema.parse({
    hosting: { provider: 'railway' },
    domain,
    domainRegistration: { provider: 'cloudflare', register: true, years: 1, autoRenew: false, privacyMode: 'redaction' },
    services: { web: {} },
  });
}

const standardCandidate = {
  name: 'example.com',
  registrable: true,
  tier: 'standard',
  pricing: { currency: 'USD', registration_cost: '10.44', renewal_cost: '10.44' },
};

describe('Cloudflare PR 4 Registrar bridge and purchase safeguards', () => {
  it('routes built-in Registrar through the bridge and converts RegistrarPurchaseRejected into a confirmed decline without double-buying on unknown errors', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'reg-builtin', defaultPlatform: 'railway' });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    const conn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cfut_test_token', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');

    vi.spyOn(CloudflareAdapter.prototype, 'resolveAccountId').mockResolvedValue(ACCOUNT_ID);
    vi.spyOn(CloudflareAdapter.prototype, 'checkRegistrarDomains').mockResolvedValue([standardCandidate]);
    const createSpy = vi.spyOn(CloudflareAdapter.prototype, 'createRegistrarRegistration')
      .mockRejectedValueOnce(new RegistrarPurchaseRejected(402));

    const envSpec = registrarEnvSpec('example.com');
    const planned = await planCloudflareDomainRegistration({ environmentSpec: envSpec, environment: env });
    expect(planned.action).toMatchObject({
      type: 'create',
      billable: true,
      requiresConfirm: true,
    });

    // 402 decline through builtin-bridge is converted to CloudflareTransportRejection and persisted as failed/completed
    const declined = await applyCloudflareDomainRegistration({
      project,
      envName: 'production',
      environmentSpec: envSpec,
      action: planned.action!,
    });
    expect(declined).toMatchObject({
      success: false,
      message: expect.stringContaining('Check the payment method on your Cloudflare account.'),
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    const afterDecline = ctx.repos.environments.findById(env.id)!.platformBindings.domainRegistrations as Record<string, Record<string, unknown>>;
    expect(afterDecline['example.com']).toMatchObject({
      state: 'failed',
      completed: true,
      failureConfirmed: true,
    });

    // Re-plan after confirmed decline produces a new create action linked to previousAttempt
    const replanned = await planCloudflareDomainRegistration({
      environmentSpec: envSpec,
      environment: ctx.repos.environments.findById(env.id),
    });
    expect(replanned.action?.type).toBe('create');

    // Network/timeout failure on create MUST NOT mark failureConfirmed — stays submitted/pending so retry polls
    createSpy.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    const unknownOutcome = await applyCloudflareDomainRegistration({
      project,
      envName: 'production',
      environmentSpec: envSpec,
      action: replanned.action!,
    });
    expect(unknownOutcome).toMatchObject({
      success: false,
      status: 'pending',
      message: expect.stringContaining('unknown'),
    });
    const afterTimeout = ctx.repos.environments.findById(env.id)!.platformBindings.domainRegistrations as Record<string, Record<string, unknown>>;
    expect(afterTimeout['example.com']).toMatchObject({
      state: 'submitted',
      completed: false,
    });
  });

  it('fails closed in both plan and apply when the Cloudflare plugin is absent and writes zero bindings', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'reg-missing', defaultPlatform: 'railway' });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    const envSpec = registrarEnvSpec('example.com');

    suspendBuiltinCloudflare();

    const planned = await planCloudflareDomainRegistration({ environmentSpec: envSpec, environment: env });
    expect(planned.action).toBeUndefined();
    expect(planned.warnings[0]).toContain(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`);

    const applied = await applyCloudflareDomainRegistration({
      project,
      envName: 'production',
      environmentSpec: envSpec,
      action: {
        id: 'domain:example.com:register',
        type: 'create',
        resource: { kind: 'domain', name: 'example.com', provider: 'cloudflare' },
        verified: true,
        billable: true,
        requiresConfirm: true,
        reason: 'Register',
        metadata: { operation: 'cloudflareRegistrarRegistration', accountId: ACCOUNT_ID },
      },
    });
    expect(applied).toMatchObject({
      success: false,
      status: 'blocked',
      error: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
    });
    expect(ctx.repos.environments.findById(env.id)!.platformBindings.domainRegistrations).toBeUndefined();
  });

  it('executes Registrar via a registered API v4 plugin, handles cross-bundle structured rejections, rejects truthy active checks, and blocks after mid-plan removal', async () => {
    suspendBuiltinCloudflare();

    let enabledOnDisk = true;
    const createSpy = vi.fn<CloudflareRegistrarTransport['createRegistration']>(async () =>
      // JSON round-trip proves zero instanceof dependency across plugin bundles
      JSON.parse(JSON.stringify(createCloudflareTransportRejection({
        kind: 'registrar_purchase_rejected',
        message: 'Forbidden',
        httpStatus: 403,
      })))
    );
    const getStatusSpy = vi.fn<CloudflareRegistrarTransport['getRegistrationStatus']>(async () => ({
      completed: true,
      created_at: '2026-12-29T00:00:00Z',
      updated_at: '2026-12-29T00:01:00Z',
      links: { self: 'https://api.cloudflare.com/client/v4/accounts/b/registrar/domains/example.com/registration' },
      state: 'succeeded',
    }));
    const hasActiveSpy = vi.fn<CloudflareRegistrarTransport['hasActiveRegistration']>(
      async () => 'true' as unknown as boolean
    );

    registerPlugin(definePlugin({
      apiVersion: 4,
      name: CLOUDFLARE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'Test Cloudflare plugin',
      providers: [{
        name: 'cloudflare',
        displayName: 'Cloudflare',
        category: 'dns',
        credentialsSchema: z.object({ apiToken: z.string().min(1) }),
        factory: () => ({ verify: async () => ({ success: true }) }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Cloudflare',
          tokenType: 'API token',
          setupUrl: 'https://dash.cloudflare.com',
          permissions: ['Registrar:Edit'],
          credentialExample: 'hv_connections provider="cloudflare" action="connect"',
        },
      }],
      cloudflareIntegration: {
        provider: 'cloudflare',
        providerPin: AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
        registrar: async () => ({
          transport: {
            resolveAccountId: async () => ACCOUNT_ID,
            searchDomains: async () => [standardCandidate],
            checkDomains: async () => [standardCandidate],
            createRegistration: createSpy,
            getRegistrationStatus: getStatusSpy,
            hasActiveRegistration: hasActiveSpy,
          },
        }),
      },
    }), { isEnabledOnDisk: () => enabledOnDisk });

    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'reg-plugin', defaultPlatform: 'railway' });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    const envSpec = registrarEnvSpec('example.com');

    // 1. Plan & apply through plugin transport with cross-bundle 403 rejection
    const planned = await planCloudflareDomainRegistration({ environmentSpec: envSpec, environment: env });
    expect(planned.action).toMatchObject({ type: 'create', billable: true, requiresConfirm: true });

    const declined = await applyCloudflareDomainRegistration({
      project,
      envName: 'production',
      environmentSpec: envSpec,
      action: planned.action!,
    });
    expect(declined).toMatchObject({
      success: false,
      message: expect.stringContaining('Check the registrar permissions on your Cloudflare connection.'),
    });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // 2. Non-boolean truthy hasActiveRegistration ("true") MUST NOT confirm ownership on an unmatched workflow timestamp
    const pendingEnv = ctx.repos.environments.create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        domainRegistrations: {
          'example.com': {
            provider: 'cloudflare',
            accountId: ACCOUNT_ID,
            attemptId: '11111111-1111-4111-8111-111111111111',
            state: 'submitted',
            completed: false,
          },
        },
      },
    });
    const pollPlan = await planCloudflareDomainRegistration({ environmentSpec: envSpec, environment: pendingEnv });
    expect(pollPlan.action?.type).toBe('update');
    const pollResult = await applyCloudflareDomainRegistration({
      project,
      envName: 'staging',
      environmentSpec: envSpec,
      action: pollPlan.action!,
    });
    expect(pollResult).toMatchObject({ success: false, status: 'pending' });
    expect(hasActiveSpy).toHaveBeenCalledTimes(1);

    // 3. Out-of-band plugin removal between plan and apply blocks before any purchase POST
    const replanned = await planCloudflareDomainRegistration({
      environmentSpec: envSpec,
      environment: ctx.repos.environments.findById(env.id),
    });
    expect(replanned.action?.type).toBe('create');
    createSpy.mockClear();
    enabledOnDisk = false;
    const blockedAfterRemoval = await applyCloudflareDomainRegistration({
      project,
      envName: 'production',
      environmentSpec: envSpec,
      action: replanned.action!,
    });
    expect(blockedAfterRemoval).toMatchObject({
      success: false,
      status: 'blocked',
      error: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
    });
    expect(createSpy).not.toHaveBeenCalled();
  });
});
