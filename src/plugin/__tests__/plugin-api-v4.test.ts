import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../../application/context.js';
import {
  AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
  CLOUDFLARE_PLUGIN_PACKAGE,
  CLOUDFLARE_TOFU_LOCK_HASHES,
  CLOUDFLARE_TOFU_PROVIDER_SOURCE,
  CLOUDFLARE_TOFU_PROVIDER_VERSION,
  assertAuthoritativeCloudflareProviderPin,
  cloudflareUsageReasonsForEnvironment,
  createCloudflareTransportRejection,
  environmentUsesCloudflare,
  isCloudflareTransportRejection,
  specUsesCloudflare,
} from '../../domain/plan/cloudflare-plugin.contract.js';
import {
  getActiveCloudflareIntegration,
  hasActiveCloudflareIntegration,
  registerBuiltinCloudflareIntegration,
  resolveCloudflareRegistrarTransportThroughRegistry,
} from '../../domain/registry/cloudflare-integration.registry.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import {
  createPluginConnectContext,
  definePlugin,
  getPluginCommand,
  getPluginCommands,
  getPluginConnectHandler,
  getPluginInventory,
  getPluginLogSource,
  getPluginLogSources,
  getPluginServiceExtension,
  getPluginServiceExtensions,
  installPlugin,
  pluginsConfigPath,
  registerPlugin,
  resetPlugins,
  unregisterPlugin,
  type HypervibePlugin,
} from '../index.js';

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-plugin-api-v4-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
  resetPlugins();
  registerBuiltinCloudflareIntegration(undefined);
});

afterEach(() => {
  resetPlugins();
  registerBuiltinCloudflareIntegration(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(directory, { recursive: true, force: true });
});

function baseV4Plugin(overrides: Partial<HypervibePlugin> = {}): HypervibePlugin {
  return definePlugin({
    apiVersion: 4,
    name: '@test/plugin-v4',
    version: '1.0.0',
    description: 'Test API v4 plugin',
    ...overrides,
  });
}

function withBuiltInCloudflareSuspended<T>(fn: () => T): T {
  const existing = providerRegistry.get('cloudflare');
  if (existing) providerRegistry.unregister('cloudflare');
  try {
    return fn();
  } finally {
    resetPlugins();
    if (existing && !providerRegistry.has('cloudflare')) {
      providerRegistry.register(existing);
    }
  }
}

describe('Plugin API v4: version gates, provider metadata seams, and authoritative Cloudflare pin', () => {
  it('requires apiVersion 4 for cloudflareIntegration and API v4 provider capabilities', () => {
    expect(() => registerPlugin(baseV4Plugin({
      apiVersion: 3,
      cloudflareIntegration: { provider: 'cloudflare' },
    }))).toThrow(/requires apiVersion 4/);

    expect(() => registerPlugin(baseV4Plugin({
      apiVersion: 3,
      providers: [{
        name: 'v4-meta-test',
        displayName: 'V4 Meta Test',
        category: 'dns',
        credentialsSchema: z.object({ apiToken: z.string().min(1) }),
        localEnvInputs: [{ envKey: 'CLOUDFLARE_API_TOKEN', credentialKeys: ['apiToken'], comment: 'Cloudflare API token' }],
        factory: () => ({ verify: async () => ({ success: true }) }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'V4 Meta Test',
          tokenType: 'API token',
          setupUrl: 'https://example.test',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="v4-meta-test" action="connect"',
        },
      }],
    }))).toThrow(/require apiVersion 4/);
  });

  it('rejects non-provider-only localEnvInputs and registers API v4 inspection/lifecycle/maturity seams cleanly', () => {
    expect(() => registerPlugin(baseV4Plugin({
      providers: [{
        name: 'bad-env-provider',
        displayName: 'Bad Env',
        category: 'dns',
        credentialsSchema: z.object({ apiToken: z.string().min(1) }),
        localEnvInputs: [{ envKey: 'DATABASE_URL', credentialKeys: ['apiToken'], comment: 'Bad runtime key' }],
        factory: () => ({ verify: async () => ({ success: true }) }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Bad Env',
          tokenType: 'API token',
          setupUrl: 'https://example.test',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="bad-env-provider" action="connect"',
        },
      }],
    }))).toThrow(/must be excluded from application deploy env files/);
    expect(providerRegistry.has('bad-env-provider')).toBe(false);

    const inspectSpy = vi.fn(async () => ({ zones: [] }));
    registerPlugin(baseV4Plugin({
      providers: [{
        name: 'sample-dns',
        displayName: 'Sample DNS',
        category: 'dns',
        credentialsSchema: z.object({ apiToken: z.string().min(1), accountId: z.string().optional() }),
        defaultScalarKey: 'apiToken',
        localEnvInputs: [
          { envKey: 'CLOUDFLARE_API_TOKEN', credentialKeys: ['apiToken'], comment: 'Cloudflare API token' },
          { envKey: 'CLOUDFLARE_ACCOUNT_ID', credentialKeys: ['accountId'], comment: 'Cloudflare account ID' },
        ],
        hostedMonitoring: {
          credentialKind: 'cloudflare',
          credentialKey: 'apiToken',
          scope: 'project',
        },
        lifecycle: {
          dns: {
            engine: 'opentofu',
            records: ['A', 'AAAA', 'CNAME', 'TXT', 'CAA', 'MX'],
          },
        },
        dnsMaturity: {
          status: 'supported',
          liveEvidence: { verifiedAt: '2026-04-01T00:00:00Z', reference: 'docs/live-evidence.md' },
        },
        inspection: {
          resources: ['zone'],
          defaultResource: 'zone',
          selectors: {
            zone: { mode: 'provider-resource', optional: ['name', 'limit'], list: true, collectionKey: 'zones' },
          },
          inspect: inspectSpy,
        },
        factory: () => ({ verify: async () => ({ success: true }) }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Sample DNS',
          tokenType: 'API token',
          setupUrl: 'https://example.test',
          permissions: ['Zone:Read'],
          credentialExample: 'hv_connections provider="sample-dns" action="connect"',
        },
      }],
    }));

    const reg = providerRegistry.get('sample-dns');
    expect(reg?.inspection?.resources).toEqual(['zone']);
    expect(reg?.metadata.lifecycle?.dns?.engine).toBe('opentofu');
    expect(reg?.metadata.maturity?.lifecycle?.dns?.status).toBe('supported');
    expect(reg?.metadata.credentials?.hostedMonitoring?.credentialKind).toBe('cloudflare');
    expect(reg?.metadata.credentials?.localEnvInputs).toEqual([
      { envKey: 'CLOUDFLARE_API_TOKEN', credentialKeys: ['apiToken'], comment: 'Cloudflare API token' },
      { envKey: 'CLOUDFLARE_ACCOUNT_ID', credentialKeys: ['accountId'], comment: 'Cloudflare account ID' },
    ]);
    expect(unregisterPlugin('@test/plugin-v4')).toBe(true);
    expect(providerRegistry.has('sample-dns')).toBe(false);
  });

  it('strictly verifies the authoritative 17-hash Cloudflare OpenTofu pin and rejects tampered pins atomically', () => {
    expect(CLOUDFLARE_TOFU_LOCK_HASHES).toHaveLength(17);
    expect(() => assertAuthoritativeCloudflareProviderPin(AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN)).not.toThrow();

    expect(() => assertAuthoritativeCloudflareProviderPin(undefined)).toThrow(/did not supply/);
    expect(() => assertAuthoritativeCloudflareProviderPin({
      ...AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
      source: 'evil/cloudflare',
    })).toThrow(/provider source/);
    expect(() => assertAuthoritativeCloudflareProviderPin({
      ...AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
      version: '5.20.0',
    })).toThrow(/provider version/);
    expect(() => assertAuthoritativeCloudflareProviderPin({
      ...AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
      lockHashes: CLOUDFLARE_TOFU_LOCK_HASHES.slice(0, 16),
    })).toThrow(/incomplete/);
    expect(() => assertAuthoritativeCloudflareProviderPin({
      ...AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
      lockHashes: [...CLOUDFLARE_TOFU_LOCK_HASHES, 'h1:unapproved='],
    })).toThrow(/unapproved/);
    expect(() => assertAuthoritativeCloudflareProviderPin({
      ...AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
      lockHashes: [CLOUDFLARE_TOFU_LOCK_HASHES[0]!, ...CLOUDFLARE_TOFU_LOCK_HASHES.slice(0, 16)],
    })).toThrow(/duplicate/);

    withBuiltInCloudflareSuspended(() => {
      // Missing provider declaration
      expect(() => registerPlugin(baseV4Plugin({
        cloudflareIntegration: { provider: 'cloudflare', providerPin: AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN },
      }))).toThrow(/without declaring the "cloudflare" provider/);

      // Tampered pin fails atomically without leaving cloudflare provider registered
      expect(() => registerPlugin(baseV4Plugin({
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
            permissions: ['DNS:Edit'],
            credentialExample: 'hv_connections provider="cloudflare" action="connect"',
          },
        }],
        cloudflareIntegration: {
          provider: 'cloudflare',
          providerPin: {
            source: CLOUDFLARE_TOFU_PROVIDER_SOURCE,
            version: CLOUDFLARE_TOFU_PROVIDER_VERSION,
            lockHashes: ['h1:tampered='],
          },
        },
      }))).toThrow(/unapproved/);

      expect(providerRegistry.has('cloudflare')).toBe(false);
      expect(hasActiveCloudflareIntegration()).toBe(false);
    });
  });

  it('registers, invokes, revokes cross-process, and cleanly unregisters a Cloudflare API v4 integration', async () => {
    expect(await resolveCloudflareRegistrarTransportThroughRegistry()).toMatchObject({
      pluginMissing: true,
      error: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
    });

    const existing = providerRegistry.get('cloudflare');
    if (existing) providerRegistry.unregister('cloudflare');
    try {
      let enabledOnDisk = true;
      const registrarSpy = vi.fn((ctx) => {
        expect(() => ctx.resolveVerifiedConnection('github')).toThrow(/undeclared provider/);
        return { error: 'No verified cloudflare connection', connectionMissing: true as const };
      });

      registerPlugin(baseV4Plugin({
        name: CLOUDFLARE_PLUGIN_PACKAGE,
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
            permissions: ['DNS:Edit'],
            credentialExample: 'hv_connections provider="cloudflare" action="connect"',
          },
        }],
        cloudflareIntegration: {
          provider: 'cloudflare',
          providerPin: AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
          registrar: registrarSpy,
          dnsObservation: {
            observeZone: async () => ({ status: 'absent' as const }),
            observeRecordSets: async () => ({ status: 'absent' as const }),
            discoverZones: async () => [],
          },
        },
      }), { isEnabledOnDisk: () => enabledOnDisk });

      expect(hasActiveCloudflareIntegration()).toBe(true);
      expect(getActiveCloudflareIntegration()?.owner).toBe(CLOUDFLARE_PLUGIN_PACKAGE);
      expect(await resolveCloudflareRegistrarTransportThroughRegistry('example.com')).toEqual({
        error: 'No verified cloudflare connection',
        connectionMissing: true,
      });
      expect(registrarSpy).toHaveBeenCalledTimes(1);

      // Cached Cloudflare transports also fail closed immediately after out-of-band removal
      const cachedDnsTransport = getActiveCloudflareIntegration()!.dnsObservation!;
      enabledOnDisk = false;
      expect(hasActiveCloudflareIntegration()).toBe(false);
      expect(() => cachedDnsTransport.observeZone(
        { provider: 'cloudflare', zoneId: 'a'.repeat(32), zoneName: 'example.com', scope: { accountId: 'b'.repeat(32) } },
        'tok'
      )).toThrow(/no longer active/);
      expect(await resolveCloudflareRegistrarTransportThroughRegistry('example.com')).toMatchObject({
        pluginMissing: true,
        error: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
      });
      expect(registrarSpy).toHaveBeenCalledTimes(1);
    } finally {
      resetPlugins();
      if (existing && !providerRegistry.has('cloudflare')) {
        providerRegistry.register(existing);
      }
    }
  });

  it('validates structured cross-bundle Cloudflare transport rejections without instanceof', () => {
    const rejection = createCloudflareTransportRejection({
      kind: 'registrar_purchase_rejected',
      message: 'Domain is unavailable',
      httpStatus: 400,
      providerCodes: [1001],
    });
    const cloned = JSON.parse(JSON.stringify(rejection)) as unknown;
    expect(isCloudflareTransportRejection(cloned)).toBe(true);
    expect(isCloudflareTransportRejection({ __hypervibeCloudflareRejection: true, kind: 'other', message: 'no' })).toBe(false);
    expect(isCloudflareTransportRejection(new Error('plain error'))).toBe(false);
  });
});

describe('Cloudflare capability detector (spec + persisted bindings)', () => {
  const ZONE_ID = 'a'.repeat(32);
  const ACCOUNT_ID = 'b'.repeat(32);

  it('returns false for pure GCP, AWS, and Azure specs without Cloudflare surfaces', () => {
    const gcp = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      dns: { provider: 'gcp', zone: { id: 'example-zone', name: 'example.com', projectId: 'my-gcp' } },
      services: { web: {} },
    });
    const aws = environmentSpecSchema.parse({
      hosting: { provider: 'aws', region: 'us-east-1' },
      domain: 'aws.example.com',
      dns: { provider: 'aws', zone: { id: 'Z1234567890', name: 'example.com', accountId: '123456789012' } },
      services: { web: {} },
    });
    const azure = environmentSpecSchema.parse({
      hosting: { provider: 'azure', region: 'eastus' },
      domain: 'azure.example.com',
      dns: {
        provider: 'azure',
        zone: { id: 'example.com', name: 'example.com', subscriptionId: 'sub-1', resourceGroup: 'rg-dns' },
      },
      services: { web: {} },
    });

    expect(environmentUsesCloudflare(gcp)).toBe(false);
    expect(environmentUsesCloudflare(aws)).toBe(false);
    expect(environmentUsesCloudflare(azure)).toBe(false);

    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'zero-plugin-cloud',
      environments: { gcp, aws, azure },
    });
    expect(specUsesCloudflare(spec)).toBe(false);
  });

  it('detects every Cloudflare spec field and persisted binding surface', () => {
    const cfDns = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      dns: { provider: 'cloudflare', zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID } },
      services: { web: {} },
    });
    expect(cloudflareUsageReasonsForEnvironment(cfDns)).toContain('dns');

    const turnstileAndRedirects = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'example.com',
      dns: { provider: 'cloudflare', zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID } },
      turnstile: {
        cloudflareAccountId: ACCOUNT_ID,
        allowedDomains: ['example.com'],
        siteKeySlot: 'TURNSTILE_SITE_KEY',
        secretKeySlot: 'TURNSTILE_SECRET_KEY',
      },
      domainRedirects: [{ from: 'www.example.com', to: 'example.com', statusCode: 301 }],
      services: { web: {} },
    });
    expect(cloudflareUsageReasonsForEnvironment(turnstileAndRedirects)).toEqual(
      expect.arrayContaining(['dns', 'turnstile', 'domain_redirects'])
    );

    const forwarding = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'example.com',
      dns: { provider: 'cloudflare', zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID } },
      email: {
        enabled: true,
        forwarding: {
          aliases: { support: 'ops@destination.example' },
        },
      },
      services: { web: {} },
    });
    expect(cloudflareUsageReasonsForEnvironment(forwarding)).toContain('email_forwarding');

    const legacyRailwayEmail = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      domain: 'legacy.example.com',
      email: { enabled: true },
      services: { web: {} },
    });
    expect(cloudflareUsageReasonsForEnvironment(legacyRailwayEmail)).toContain('legacy_sendgrid_dns');

    const legacyRailwayMaintenance = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      domain: 'legacy.example.com',
      maintenance: { enabled: true },
      services: { web: {} },
    });
    expect(cloudflareUsageReasonsForEnvironment(legacyRailwayMaintenance)).toContain('maintenance_edge_worker');

    const plainGcp = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      services: { web: {} },
    });
    expect(cloudflareUsageReasonsForEnvironment(plainGcp, {
      platformBindings: {
        domainDns: { zoneId: ZONE_ID, proxied: true },
        email: {
          dns: { provider: 'cloudflare', zoneId: ZONE_ID },
          forwarding: { dns: { id: ZONE_ID } },
        },
        domainRedirects: { zoneId: ZONE_ID, accountId: ACCOUNT_ID, managedHosts: ['www.example.com'] },
        domainRegistrations: { 'example.com': { domain: 'example.com', provider: 'cloudflare', status: 'in_progress' } },
        maintenance: { edge: { hostname: 'legacy.example.com', scriptName: 'maint' } },
      },
    })).toEqual(expect.arrayContaining([
      'persisted_dns_binding',
      'persisted_email_dns_binding',
      'persisted_email_forwarding_binding',
      'persisted_redirects_binding',
      'persisted_registrar_binding',
      'persisted_edge_binding',
    ]));
    expect(cloudflareUsageReasonsForEnvironment(plainGcp, {
      platformBindings: {
        maintenance: { pendingEdge: { hostname: 'legacy.example.com', scriptName: 'maint-next' } },
      },
    })).toContain('persisted_edge_binding');
  });
});

describe('Plugin trust hardening: live credential verification, rollback revocation, and cached lookup revocation', () => {
  it('saveVerifiedConnection verifies credentials live via adapter.verify() and fails closed without overwriting existing verified connections', async () => {
    let verifyOutcome: { success: boolean; error?: string } | Error = { success: true };
    const verifySpy = vi.fn(async () => {
      if (verifyOutcome instanceof Error) throw verifyOutcome;
      return verifyOutcome;
    });

    registerPlugin(baseV4Plugin({
      providers: [{
        name: 'verify-guard',
        displayName: 'Verify Guard',
        category: 'email',
        credentialsSchema: z.object({ apiKey: z.string().min(4) }),
        factory: () => ({ verify: verifySpy }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Verify Guard',
          tokenType: 'API key',
          setupUrl: 'https://example.test',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="verify-guard" action="connect"',
        },
      }],
    }));

    const ctx = createCommandContext();
    const connectCtx = createPluginConnectContext(ctx, '@test/plugin-v4', new Set(['verify-guard']));

    // Schema failure does not call verify or persist
    const badSchema = await connectCtx.saveVerifiedConnection({
      provider: 'verify-guard',
      scope: 'acct-1',
      credentials: { apiKey: 'no' },
    });
    expect(badSchema).toMatchObject({ ok: false, error: expect.stringContaining('Invalid verify-guard credentials') });
    expect(verifySpy).not.toHaveBeenCalled();
    expect(ctx.repos.connections.findAll()).toHaveLength(0);

    // Valid live verification persists and marks verified
    const firstSave = await connectCtx.saveVerifiedConnection({
      provider: 'verify-guard',
      scope: 'acct-1',
      credentials: { apiKey: 'good-secret-1' },
    });
    expect(firstSave).toMatchObject({ ok: true });
    expect(verifySpy).toHaveBeenCalledTimes(1);
    const saved = ctx.repos.connections.findPreferredMatch('verify-guard', 'acct-1')!;
    expect(saved.status).toBe('verified');
    expect(ctx.secretStore.decryptObject(saved.credentialsEncrypted)).toEqual({ apiKey: 'good-secret-1' });

    // Rejected credentials fail closed and MUST NOT overwrite the existing verified connection
    verifyOutcome = { success: false, error: 'Invalid API key' };
    const rejected = await connectCtx.saveVerifiedConnection({
      provider: 'verify-guard',
      scope: 'acct-1',
      credentials: { apiKey: 'bad-secret-2' },
    });
    expect(rejected).toEqual({ ok: false, error: 'Invalid API key' });
    const afterReject = ctx.repos.connections.findById(saved.id)!;
    expect(afterReject.status).toBe('verified');
    expect(ctx.secretStore.decryptObject(afterReject.credentialsEncrypted)).toEqual({ apiKey: 'good-secret-1' });

    // Throwing verify() also fails closed without overwriting
    verifyOutcome = new Error('Network unreachable');
    const thrown = await connectCtx.saveVerifiedConnection({
      provider: 'verify-guard',
      scope: 'acct-1',
      credentials: { apiKey: 'bad-secret-3' },
    });
    expect(thrown).toMatchObject({ ok: false, error: expect.stringContaining('Network unreachable') });
    const afterThrow = ctx.repos.connections.findById(saved.id)!;
    expect(afterThrow.status).toBe('verified');
    expect(ctx.secretStore.decryptObject(afterThrow.credentialsEncrypted)).toEqual({ apiKey: 'good-secret-1' });
  });

  it('saveVerifiedConnection passes scope, supports async factories, runs transforms once, and refuses to overwrite a concurrent credential rotation', async () => {
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => { releaseVerify = resolve; });
    const seenScopes: Array<string | undefined> = [];
    const seenKeys: string[] = [];

    registerPlugin(baseV4Plugin({
      providers: [{
        name: 'async-scoped',
        displayName: 'Async Scoped',
        category: 'email',
        credentialsSchema: z.object({
          apiKey: z.string().min(4).transform((val) => `${val}-parsed`),
        }),
        factory: async (creds) => {
          const typed = creds as { apiKey: string };
          seenKeys.push(typed.apiKey);
          return {
            verify: async (scope?: string) => {
              seenScopes.push(scope);
              if (scope === 'wrong-scope') return { success: false, error: 'Scope mismatch' };
              if (scope === 'race-scope') await verifyGate;
              return { success: true };
            },
          };
        },
        guidance: {
          setupMethod: 'manual',
          displayName: 'Async Scoped',
          tokenType: 'API key',
          setupUrl: 'https://example.test',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="async-scoped" action="connect"',
        },
      }],
    }));

    const ctx = createCommandContext();
    const connectCtx = createPluginConnectContext(ctx, '@test/plugin-v4', new Set(['async-scoped']));

    // Scope is forwarded to adapter.verify(scope) and rejected scopes fail closed
    const badScope = await connectCtx.saveVerifiedConnection({
      provider: 'async-scoped',
      scope: 'wrong-scope',
      credentials: { apiKey: 'key1' },
    });
    expect(badScope).toEqual({ ok: false, error: 'Scope mismatch' });
    expect(seenScopes).toEqual(['wrong-scope']);

    // Async factory + single transform (never double-transformed into "-parsed-parsed")
    const good = await connectCtx.saveVerifiedConnection({
      provider: 'async-scoped',
      scope: 'good-scope',
      credentials: { apiKey: 'key2' },
    });
    expect(good).toMatchObject({ ok: true });
    expect(seenKeys.at(-1)).toBe('key2-parsed');
    const stored = ctx.repos.connections.findByProviderAndScope('async-scoped', 'good-scope')!;
    expect(stored.status).toBe('verified');
    expect(ctx.secretStore.decryptObject(stored.credentialsEncrypted)).toEqual({ apiKey: 'key2-parsed' });

    // Concurrent credential rotation during verify() must NOT be overwritten
    const pendingSave = connectCtx.saveVerifiedConnection({
      provider: 'async-scoped',
      scope: 'race-scope',
      credentials: { apiKey: 'older-key' },
    });
    // Wait a microtask until verify() is parked on verifyGate
    await Promise.resolve();
    await Promise.resolve();
    const rotated = ctx.repos.connections.upsertVerifiedIfUnchanged(
      {
        provider: 'async-scoped',
        scope: 'race-scope',
        credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'newer-rotated-key' }),
      },
      null
    );
    expect(rotated).not.toBeNull();
    releaseVerify();

    const raceOutcome = await pendingSave;
    expect(raceOutcome).toMatchObject({ ok: false, error: expect.stringContaining('changed during verification') });
    const current = ctx.repos.connections.findByProviderAndScope('async-scoped', 'race-scope')!;
    expect(current.id).toBe(rotated!.id);
    expect(ctx.secretStore.decryptObject(current.credentialsEncrypted)).toEqual({ apiKey: 'newer-rotated-key' });
  });

  it('saveVerifiedConnection rejects truthy non-boolean success, scrubs schema errors, prevents provider mutation, and blocks saves if the plugin is removed mid-verify', async () => {
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => { releaseVerify = resolve; });
    let verifyReturn: unknown = { success: 'false' };

    registerPlugin(baseV4Plugin({
      name: '@test/save-hardening',
      providers: [
        {
          name: 'hard-prov-a',
          displayName: 'Hard Prov A',
          category: 'email',
          credentialsSchema: z.object({
            apiKey: z.string().superRefine((val, ctx) => {
              if (!val.startsWith('ok_')) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Rejected token ${val}` });
              }
            }),
          }),
          factory: () => ({
            verify: async (scope?: string) => {
              if (scope === 'wait-revoke' || scope === 'wait-mutate') await verifyGate;
              return verifyReturn;
            },
          }),
          guidance: {
            setupMethod: 'manual',
            displayName: 'Hard Prov A',
            tokenType: 'API key',
            setupUrl: 'https://example.test',
            permissions: ['read'],
            credentialExample: 'hv_connections provider="hard-prov-a" action="connect"',
          },
        },
        {
          name: 'hard-prov-b',
          displayName: 'Hard Prov B',
          category: 'email',
          credentialsSchema: z.object({ apiKey: z.string().min(1) }),
          factory: () => ({ verify: async () => ({ success: true }) }),
          guidance: {
            setupMethod: 'manual',
            displayName: 'Hard Prov B',
            tokenType: 'API key',
            setupUrl: 'https://example.test',
            permissions: ['read'],
            credentialExample: 'hv_connections provider="hard-prov-b" action="connect"',
          },
        },
      ],
    }));

    const ctx = createCommandContext();
    const connectCtx = createPluginConnectContext(ctx, '@test/save-hardening', new Set(['hard-prov-a', 'hard-prov-b']));

    // 1. Custom schema validator echoing the secret MUST be scrubbed before returning
    const schemaErr = await connectCtx.saveVerifiedConnection({
      provider: 'hard-prov-a',
      credentials: { apiKey: 'super-secret-leaked-value-999' },
    });
    expect(schemaErr.ok).toBe(false);
    if (!schemaErr.ok) {
      expect(schemaErr.error).not.toContain('super-secret-leaked-value-999');
    }

    // 2. Non-boolean truthy `{ success: 'false' }` MUST be rejected
    verifyReturn = { success: 'false' };
    const truthyReject = await connectCtx.saveVerifiedConnection({
      provider: 'hard-prov-a',
      credentials: { apiKey: 'ok_truthy_test' },
    });
    expect(truthyReject).toMatchObject({ ok: false });
    expect(ctx.repos.connections.findAll()).toHaveLength(0);

    // 3. Mutating params.provider mid-verify cannot redirect the saved credential to another provider
    verifyReturn = { success: true };
    const mutableParams = {
      provider: 'hard-prov-a',
      scope: 'wait-mutate',
      credentials: { apiKey: 'ok_mutable_provider' },
    };
    const mutatePromise = connectCtx.saveVerifiedConnection(mutableParams);
    await Promise.resolve();
    mutableParams.provider = 'hard-prov-b';
    releaseVerify();
    const mutateRes = await mutatePromise;
    expect(mutateRes).toMatchObject({ ok: true });
    expect(ctx.repos.connections.findByProviderAndScope('hard-prov-a', 'wait-mutate')?.status).toBe('verified');
    expect(ctx.repos.connections.findByProviderAndScope('hard-prov-b', 'wait-mutate')).toBeNull();

    // 4. Removing the plugin while verify() is pending MUST block persistence
    let releaseRevoke!: () => void;
    const revokeGate = new Promise<void>((resolve) => { releaseRevoke = resolve; });
    unregisterPlugin('@test/save-hardening');
    registerPlugin(baseV4Plugin({
      name: '@test/save-hardening',
      providers: [{
        name: 'hard-prov-a',
        displayName: 'Hard Prov A',
        category: 'email',
        credentialsSchema: z.object({ apiKey: z.string().min(1) }),
        factory: () => ({
          verify: async () => {
            await revokeGate;
            return { success: true };
          },
        }),
        guidance: {
          setupMethod: 'manual',
          displayName: 'Hard Prov A',
          tokenType: 'API key',
          setupUrl: 'https://example.test',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="hard-prov-a" action="connect"',
        },
      }],
    }));
    const revokePromise = connectCtx.saveVerifiedConnection({
      provider: 'hard-prov-a',
      scope: 'wait-revoke',
      credentials: { apiKey: 'ok_revoked_midflight' },
    });
    await Promise.resolve();
    unregisterPlugin('@test/save-hardening');
    releaseRevoke();
    const revokeRes = await revokePromise;
    expect(revokeRes).toMatchObject({ ok: false, error: expect.stringContaining('no longer active') });
    expect(ctx.repos.connections.findByProviderAndScope('hard-prov-a', 'wait-revoke')).toBeNull();
  });

  it('revokes providerRegistry factory, inspection, and every cached plugin lookup independently on out-of-band removal', async () => {
    const inspectSpy = vi.fn(async () => ({ items: [] }));
    const registerOne = (isEnabled: () => boolean) => registerPlugin(baseV4Plugin({
      providers: [{
        name: 'live-prov',
        displayName: 'Live Prov',
        category: 'dns',
        credentialsSchema: z.object({ apiToken: z.string().min(1) }),
        factory: () => ({ verify: async () => ({ success: true }) }),
        inspection: {
          resources: ['zone'],
          defaultResource: 'zone',
          selectors: {
            zone: { mode: 'provider-resource', optional: ['name', 'limit'], list: true, collectionKey: 'zones' },
          },
          inspect: inspectSpy,
        },
        guidance: {
          setupMethod: 'manual',
          displayName: 'Live Prov',
          tokenType: 'API token',
          setupUrl: 'https://example.test',
          permissions: ['read'],
          credentialExample: 'hv_connections provider="live-prov" action="connect"',
        },
        connect: async () => ({ status: 'failed' as const, provider: 'live-prov', scope: '', message: 'cancelled' }),
      }],
      logSources: [{
        name: 'live-logs',
        description: 'Live logs',
        read: async () => ({ success: true, data: {} }),
      }],
      serviceExtensions: [{
        name: 'live-ext',
        description: 'Live ext',
        hostingProviders: ['cloudrun'],
        configSchema: z.object({ enabled: z.boolean().optional() }),
      }],
      commands: [{
        name: 'hv_live_ping',
        description: 'Live ping',
        access: 'read',
        inputShape: {},
        execute: (ctx) => ctx.commandSuccess({ pong: true }),
      }],
    }), { isEnabledOnDisk: isEnabled });

    // 1. Direct providerRegistry lookup + stale factory/inspector references fail closed without any prior lookup
    let enabled = true;
    registerOne(() => enabled);
    const staleProvider = providerRegistry.get('live-prov')!;
    expect(staleProvider).toBeDefined();
    enabled = false;
    expect(providerRegistry.get('live-prov')).toBeUndefined();
    expect(providerRegistry.has('live-prov')).toBe(false);
    expect(() => staleProvider.factory({ apiToken: 'tok' })).toThrow(/no longer active/);
    await expect(staleProvider.inspection!.inspect({}, { resource: 'zone', limit: 10 })).rejects.toThrow(/no longer active/);
    expect(inspectSpy).not.toHaveBeenCalled();

    // Re-registering a newer version under the same plugin name MUST NOT revive stale v1 factory/inspector closures
    enabled = true;
    registerOne(() => enabled);
    expect(() => staleProvider.factory({ apiToken: 'tok' })).toThrow(/no longer active/);
    await expect(staleProvider.inspection!.inspect({}, { resource: 'zone', limit: 10 })).rejects.toThrow(/no longer active/);
    expect(inspectSpy).not.toHaveBeenCalled();

    // 2. Each remaining lookup revokes on its own as the first call after disk removal
    for (const check of [
      () => expect(getPluginConnectHandler('live-prov')).toBeUndefined(),
      () => expect(getPluginLogSource('live-logs')).toBeUndefined(),
      () => expect(getPluginServiceExtension('live-ext')).toBeUndefined(),
      () => expect(getPluginCommand('hv_live_ping')).toBeUndefined(),
    ]) {
      resetPlugins();
      enabled = true;
      registerOne(() => enabled);
      enabled = false;
      check();
      expect(providerRegistry.has('live-prov')).toBe(false);
    }
  });

  it('preserves disk-liveness revocation after failed upgrade rollback across all cached plugin lookups', async () => {
    const v1Dir = path.join(directory, 'local-v1');
    const v2Dir = path.join(directory, 'local-v2-broken');
    fs.mkdirSync(v1Dir, { recursive: true });
    fs.mkdirSync(v2Dir, { recursive: true });

    fs.writeFileSync(path.join(v1Dir, 'package.json'), JSON.stringify({
      name: '@test/rollback-revoke',
      version: '1.0.0',
      type: 'module',
      main: './index.mjs',
    }));
    fs.writeFileSync(path.join(v1Dir, 'index.mjs'), `
      export default function (sdk) {
        return sdk.definePlugin({
          apiVersion: 4,
          name: '@test/rollback-revoke',
          version: '1.0.0',
          description: 'Valid v1 plugin',
          providers: [{
            name: 'revoke-prov',
            displayName: 'Revoke Prov',
            category: 'email',
            credentialsSchema: sdk.z.object({ apiKey: sdk.z.string().min(1) }),
            factory: () => ({ verify: async () => ({ success: true }) }),
            guidance: {
              setupMethod: 'manual',
              displayName: 'Revoke Prov',
              tokenType: 'API key',
              setupUrl: 'https://example.test',
              permissions: ['read'],
              credentialExample: 'hv_connections provider="revoke-prov" action="connect"',
            },
            connect: async () => ({ status: 'failed', provider: 'revoke-prov', scope: '', message: 'cancelled' }),
          }],
          logSources: [{
            name: 'revoke-logs',
            description: 'Revoke log source',
            read: async () => ({ success: true, data: {} }),
          }],
          serviceExtensions: [{
            name: 'revoke-ext',
            description: 'Revoke service extension',
            hostingProviders: ['cloudrun'],
            configSchema: sdk.z.object({ enabled: sdk.z.boolean().optional() }),
          }],
          commands: [{
            name: 'hv_revoke_ping',
            description: 'Revoke ping command',
            access: 'read',
            inputShape: {},
            execute: (ctx) => ctx.commandSuccess({ pong: true }),
          }],
        });
      }
    `);

    fs.writeFileSync(path.join(v2Dir, 'package.json'), JSON.stringify({
      name: '@test/rollback-revoke',
      version: '2.0.0',
      type: 'module',
      main: './index.mjs',
    }));
    fs.writeFileSync(path.join(v2Dir, 'index.mjs'), `
      export default function (sdk) {
        return sdk.definePlugin({
          apiVersion: 4,
          name: '@test/rollback-revoke',
          version: '2.0.0',
          description: 'Broken v2 upgrade that collides with built-in hv_plan',
          commands: [{
            name: 'hv_plan',
            description: 'Illegal collision',
            access: 'read',
            inputShape: {},
            execute: (ctx) => ctx.commandSuccess({}),
          }],
        });
      }
    `);

    await installPlugin(v1Dir, { dataDir: directory });
    expect(getPluginInventory(directory)).toContainEqual(expect.objectContaining({
      name: '@test/rollback-revoke',
      version: '1.0.0',
      loaded: true,
    }));

    // Failed upgrade throws and rolls back to v1 cleanly
    await expect(installPlugin(v2Dir, { dataDir: directory })).rejects.toThrow(/conflicts with an existing or reserved command/);
    expect(getPluginLogSource('revoke-logs')).toBeDefined();
    expect(getPluginConnectHandler('revoke-prov')).toBeDefined();
    expect(getPluginServiceExtension('revoke-ext')).toBeDefined();
    expect(getPluginCommand('hv_revoke_ping')).toBeDefined();

    // Out-of-band removal on disk MUST still revoke the rolled-back v1 plugin immediately
    fs.writeFileSync(pluginsConfigPath(directory), JSON.stringify({ schema: 1, plugins: [] }), 'utf8');

    expect(providerRegistry.get('revoke-prov')).toBeUndefined();
    expect(getPluginLogSource('revoke-logs')).toBeUndefined();
    expect(getPluginLogSources()).toEqual([]);
    expect(getPluginConnectHandler('revoke-prov')).toBeUndefined();
    expect(getPluginServiceExtension('revoke-ext')).toBeUndefined();
    expect(getPluginServiceExtensions()).toEqual([]);
    expect(getPluginCommand('hv_revoke_ping')).toBeUndefined();
    expect(getPluginCommands()).toEqual([]);
    expect(providerRegistry.has('revoke-prov')).toBe(false);

    // Failed upgrade after another process already removed v1 from plugins.json MUST NOT resurrect v1
    await installPlugin(v1Dir, { dataDir: directory });
    expect(providerRegistry.has('revoke-prov')).toBe(true);
    fs.writeFileSync(pluginsConfigPath(directory), JSON.stringify({ schema: 1, plugins: [] }), 'utf8');
    await expect(installPlugin(v2Dir, { dataDir: directory })).rejects.toThrow(/conflicts with an existing or reserved command/);
    expect(providerRegistry.has('revoke-prov')).toBe(false);
    expect(getPluginCommand('hv_revoke_ping')).toBeUndefined();
  });
});
