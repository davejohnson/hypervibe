import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { PublicDnsClient, type PublicDnsRead } from '../../adapters/dns/public-dns.client.js';
import { discoverDnsZone } from '../../adapters/dns-observation/discover-zone.js';
import { registerBuiltinCloudflareBridge } from '../../adapters/providers/cloudflare/builtin-bridge.js';
import {
  AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
  CLOUDFLARE_PLUGIN_PACKAGE,
} from '../../domain/plan/cloudflare-plugin.contract.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import {
  getActiveCloudflareIntegration,
  hasActiveCloudflareIntegration,
  registerBuiltinCloudflareIntegration,
} from '../../domain/registry/cloudflare-integration.registry.js';
import { providerRegistry, type RegisteredProvider } from '../../domain/registry/provider.registry.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { definePlugin, registerPlugin, resetPlugins } from '../../plugin/index.js';
import { observeCloudflareWebDomainDrift } from '../cloudflare-domain-drift.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import '../providers.js';
import { requiredConnectionChecklist } from '../spec-connections.js';

const ZONE_ID = 'a'.repeat(32);
const ACCOUNT_ID = 'b'.repeat(32);

let directory: string;
let savedBuiltinProvider: RegisteredProvider | undefined;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-cf-bridge-'));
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

describe('Cloudflare PR 3 bridge: connections, checklist, preflight, zone discovery, drift, and hv_inspect', () => {
  it('activates the temporary built-in bridge by default and stops falsely requiring Cloudflare for native GCP/AWS/Azure DNS', () => {
    expect(hasActiveCloudflareIntegration()).toBe(true);
    expect(getActiveCloudflareIntegration()?.owner).toBe('builtin:cloudflare');

    const ctx = createCommandContext();
    const gcpEnv = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      dns: { provider: 'gcp', zone: { id: 'example-zone', name: 'example.com', projectId: 'my-gcp' } },
      services: { web: {} },
    });
    const awsEnv = environmentSpecSchema.parse({
      hosting: { provider: 'aws', region: 'us-east-1' },
      domain: 'aws.example.com',
      dns: { provider: 'aws', zone: { id: 'Z1234567890', name: 'example.com', accountId: '123456789012' } },
      services: { web: {} },
    });
    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'native-dns-app',
      environments: { gcp: gcpEnv, aws: awsEnv },
    });

    const checklist = requiredConnectionChecklist(ctx, spec);
    expect(checklist.required.some((entry) => entry.provider === 'cloudflare')).toBe(false);

    const gcpPreflight = new PlanService().preflight(gcpEnv, 'gcp', spec);
    expect(gcpPreflight.some((entry) => entry.provider === 'cloudflare')).toBe(false);

    const awsPreflight = new PlanService().preflight(awsEnv, 'aws', spec);
    expect(awsPreflight.some((entry) => entry.provider === 'cloudflare')).toBe(false);
  });

  it('fails closed with plugin_missing across checklist, preflight, zone discovery, drift, hv_inspect, and hv_connections while allowing stale removal', async () => {
    const ctx = createCommandContext();
    const conn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cf-tok', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');

    const cfEnv = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      dns: {
        provider: 'cloudflare',
        zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID },
        policy: { proxy: 'on' },
      },
      services: { web: {} },
    });
    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'cf-missing-plugin',
      environments: { production: cfEnv },
    });

    // Simulate PR 6 state where built-in Cloudflare is absent and @hypervibe/plugin-cloudflare is not installed
    suspendBuiltinCloudflare();
    expect(hasActiveCloudflareIntegration()).toBe(false);
    expect(providerRegistry.has('cloudflare')).toBe(false);

    // 1. Checklist reports plugin_missing even when a verified connection row exists in SQLite
    const checklist = requiredConnectionChecklist(ctx, spec);
    expect(checklist.required).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'plugin_missing',
      scope: 'example.com',
      guidance: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
    }));

    // 2. Preflight blocks with prerequisite naming the plugin install command
    const preflight = new PlanService().preflight(cfEnv, 'production', spec);
    expect(preflight).toContainEqual(expect.objectContaining({
      category: 'prerequisite',
      provider: 'cloudflare',
      policy: 'hard',
      reason: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
    }));

    // 3. Zone discovery returns an actionable missing-plugin message when public NS delegates to Cloudflare
    vi.spyOn(PublicDnsClient.prototype, 'query').mockResolvedValue({
      status: 'known',
      authenticated: false,
      code: 0,
      answers: [
        { name: 'example.com.', type: 2, data: 'anna.ns.cloudflare.com.' },
        { name: 'example.com.', type: 2, data: 'jay.ns.cloudflare.com.' },
      ],
    } as PublicDnsRead);
    const discovered = await discoverDnsZone(ctx, 'app.example.com', 'acme/repo');
    expect(discovered).toMatchObject({
      provider: 'cloudflare',
      message: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
    });

    // 4. Web domain drift check returns an honest non-blocking warning + diagnostic without crashing
    const drift = await observeCloudflareWebDomainDrift({ environmentSpec: cfEnv });
    expect(drift.checks).toEqual([]);
    expect(drift.warnings[0]).toContain(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`);
    expect(drift.diagnostics?.[0]).toMatchObject({
      category: 'unknown',
      provider: 'cloudflare',
      operation: 'observe_domain_drift',
    });

    // 5. hv_inspect provider="cloudflare" returns UNSUPPORTED with pluginMissing
    const commands = createCommandRegistry(ctx);
    const inspectRes = await commands.execute('hv_inspect', { provider: 'cloudflare', resource: 'zone' });
    expect(inspectRes).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        message: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
        details: expect.objectContaining({ pluginMissing: true, package: CLOUDFLARE_PLUGIN_PACKAGE }),
      },
    });

    // 6. hv_connections action="connect" & action="describe" fail closed with pluginMissing,
    // while action="remove" still lets the user delete a stale saved Cloudflare connection
    const connectRes = await commands.execute('hv_connections', {
      action: 'connect',
      provider: 'cloudflare',
      scope: 'example.com',
    });
    expect(connectRes).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        message: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
      },
    });

    const describeRes = await commands.execute('hv_connections', {
      action: 'describe',
      provider: 'cloudflare',
    });
    expect(describeRes).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        message: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
      },
    });

    const removeRes = await commands.execute('hv_connections', {
      action: 'remove',
      provider: 'cloudflare',
      scope: 'example.com',
    });
    expect(removeRes.ok).toBe(true);
    expect(ctx.repos.connections.findAllByProvider('cloudflare')).toEqual([]);
  });

  it('routes connect, zone discovery, drift posture, and hv_inspect through a registered API v4 Cloudflare plugin', async () => {
    suspendBuiltinCloudflare();

    const connectSpy = vi.fn(async () => ({
      status: 'connected' as const,
      provider: 'cloudflare',
      scope: 'example.com',
      message: 'Connected via API v4 Cloudflare plugin',
      connectedNext: ['hv_plan'],
    }));
    const inspectSpy = vi.fn(async () => ({
      observation: 'present',
      resource: 'zone',
      zones: [{ id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID }],
      truncated: false,
      partial: false,
    }));
    const discoverSpy = vi.fn(async () => [{
      provider: 'cloudflare' as const,
      zoneId: ZONE_ID,
      zoneName: 'example.com',
      scope: { accountId: ACCOUNT_ID },
    }]);
    const observeZoneSpy = vi.fn(async () => ({
      status: 'present' as const,
      value: {
        identity: { provider: 'cloudflare' as const, zoneId: ZONE_ID, zoneName: 'example.com', scope: { accountId: ACCOUNT_ID } },
        providerNativeId: ZONE_ID,
        visibility: 'public' as const,
        dnssec: 'disabled' as const,
        nameservers: ['anna.ns.cloudflare.com', 'jay.ns.cloudflare.com'],
      },
    }));
    const postureSpy = vi.fn(async () => ({
      hostname: 'app.example.com',
      zoneId: ZONE_ID,
      zoneName: 'example.com',
      proxied: false,
      sslMode: 'full' as const,
      dnsUrl: 'https://dash.cloudflare.com/dns',
      sslUrl: 'https://dash.cloudflare.com/ssl',
    }));

    registerPlugin(definePlugin({
      apiVersion: 4,
      name: CLOUDFLARE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'Test Cloudflare plugin',
      providers: [{
        name: 'cloudflare',
        displayName: 'Cloudflare',
        category: 'dns',
        credentialsSchema: z.object({ apiToken: z.string().min(1), accountId: z.string().optional() }),
        factory: () => ({ verify: async () => ({ success: true }) }),
        connect: connectSpy,
        inspection: {
          resources: ['zone'],
          defaultResource: 'zone',
          selectors: {
            zone: { mode: 'provider-resource', optional: ['scope', 'name', 'limit'], list: true, collectionKey: 'zones' },
          },
          inspect: inspectSpy,
        },
        guidance: {
          setupMethod: 'manual',
          displayName: 'Cloudflare',
          tokenType: 'API token',
          setupUrl: 'https://dash.cloudflare.com/profile/api-tokens',
          permissions: ['DNS:Edit'],
          credentialExample: 'hv_connections provider="cloudflare" scope="example.com" action="connect"',
        },
      }],
      cloudflareIntegration: {
        provider: 'cloudflare',
        providerPin: AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
        dnsObservation: {
          discoverZones: discoverSpy,
          observeZone: observeZoneSpy,
          observeRecordSets: async () => ({ status: 'absent' }),
        },
        observeWebDomainPosture: postureSpy,
      },
    }));

    const ctx = createCommandContext();
    const conn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'plugin-tok', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');

    const commands = createCommandRegistry(ctx);
    const connectRes = await commands.execute('hv_connections', {
      action: 'connect',
      provider: 'cloudflare',
      scope: 'example.com',
    });
    expect(connectRes).toMatchObject({
      ok: true,
      data: { status: 'connected', provider: 'cloudflare', scope: 'example.com' },
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);

    const inspectRes = await commands.execute('hv_inspect', {
      provider: 'cloudflare',
      scope: 'example.com',
      resource: 'zone',
    });
    expect(inspectRes).toMatchObject({
      ok: true,
      data: { zones: [{ id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID }] },
    });
    expect(inspectSpy).toHaveBeenCalledTimes(1);

    vi.spyOn(PublicDnsClient.prototype, 'query').mockResolvedValue({
      status: 'known',
      authenticated: false,
      code: 0,
      answers: [
        { name: 'example.com.', type: 2, data: 'anna.ns.cloudflare.com.' },
        { name: 'example.com.', type: 2, data: 'jay.ns.cloudflare.com.' },
      ],
    } as PublicDnsRead);
    const discovered = await discoverDnsZone(ctx, 'app.example.com', 'acme/repo');
    expect(discovered).toEqual({
      dns: {
        provider: 'cloudflare',
        connectionScope: 'example.com',
        zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID },
      },
    });
    expect(discoverSpy).toHaveBeenCalledTimes(1);
    expect(observeZoneSpy).toHaveBeenCalledTimes(1);

    const cfEnv = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      dns: {
        provider: 'cloudflare',
        zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID },
        policy: { proxy: 'on' },
      },
      services: { web: {} },
    });
    const drift = await observeCloudflareWebDomainDrift({ environmentSpec: cfEnv });
    expect(postureSpy).toHaveBeenCalledTimes(1);
    expect(drift.warnings[0]).toContain('DNS only (proxied: false / gray cloud)');
  });

  it('rejects contradictory plugin zone identities and enforces live revocation, distinct scopes, redirects, Turnstile hostnames, and persisted bindings', async () => {
    const ctx = createCommandContext();
    // Build CommandRegistry BEFORE suspending Cloudflare to verify live revocation on an already-running server
    const runningCommands = createCommandRegistry(ctx);

    // 1. Distinct zones & exact pinned connectionScope cannot be satisfied by unrelated tokens
    const netConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.net',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'tok-net', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(netConn.id, 'verified');

    const multiZoneEnv = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      dns: { provider: 'cloudflare', zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID } },
      domains: [{
        domain: 'api.example.net',
        dns: { provider: 'cloudflare', zone: { id: 'c'.repeat(32), name: 'example.net', accountId: ACCOUNT_ID } },
      }],
      services: { web: {} },
    });
    const multiSpec = projectSpecSchema.parse({
      version: 1,
      project: 'multi-zone',
      environments: { production: multiZoneEnv },
    });
    const multiChecklist = requiredConnectionChecklist(ctx, multiSpec);
    expect(multiChecklist.required).toContainEqual(expect.objectContaining({ provider: 'cloudflare', scope: 'example.net', status: 'verified' }));
    expect(multiChecklist.required).toContainEqual(expect.objectContaining({ provider: 'cloudflare', scope: 'example.com', status: 'missing' }));
    expect(new PlanService().preflight(multiZoneEnv, 'production', multiSpec)).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      scope: 'example.com',
    }));

    // Pinned dns.connectionScope is not satisfied by a domain-scoped connection
    const pinnedEnv = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.net',
      dns: {
        provider: 'cloudflare',
        connectionScope: 'pinned-org-token',
        zone: { id: ZONE_ID, name: 'example.net', accountId: ACCOUNT_ID },
      },
      services: { web: {} },
    });
    const pinnedSpec = projectSpecSchema.parse({ version: 1, project: 'pinned-scope', environments: { production: pinnedEnv } });
    expect(requiredConnectionChecklist(ctx, pinnedSpec).missing).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      scope: 'pinned-org-token',
      status: 'missing',
    }));
    expect(new PlanService().preflight(pinnedEnv, 'production', pinnedSpec)).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      scope: 'pinned-org-token',
    }));

    // 2. Redirect checks its own source DNS zone (example.net), not native Google DNS (example.com)
    const redirectEnv = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      dns: { provider: 'gcp', zone: { id: 'gcp-zone', name: 'example.com', projectId: 'my-gcp' } },
      domains: [{
        domain: 'api.example.net',
        dns: { provider: 'cloudflare', zone: { id: 'c'.repeat(32), name: 'example.net', accountId: ACCOUNT_ID } },
      }],
      domainRedirects: [{ from: 'old.example.net', to: 'app.example.com', statusCode: 301 }],
      services: { web: {} },
    });
    const redirectSpec = projectSpecSchema.parse({ version: 1, project: 'redirect-zone', environments: { production: redirectEnv } });
    expect(requiredConnectionChecklist(ctx, redirectSpec).missing.some((item) => item.provider === 'cloudflare')).toBe(false);
    expect(new PlanService().preflight(redirectEnv, 'production', redirectSpec).some((item) => item.provider === 'cloudflare')).toBe(false);

    // 3. Turnstile-only environment scopes to allowedDomains (example.net token does not satisfy app.example.com)
    const turnstileOnlyEnv = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      turnstile: {
        cloudflareAccountId: ACCOUNT_ID,
        allowedDomains: ['app.example.com'],
        siteKeySlot: 'TURNSTILE_SITE_KEY',
        secretKeySlot: 'TURNSTILE_SECRET_KEY',
      },
      services: { web: {} },
    });
    const turnstileSpec = projectSpecSchema.parse({
      version: 1,
      project: 'turnstile-only',
      secrets: {
        TURNSTILE_SITE_KEY: { ownership: 'delegated', environments: ['production'], principal: 'cloudflare' },
        TURNSTILE_SECRET_KEY: { ownership: 'delegated', environments: ['production'], principal: 'cloudflare' },
      },
      environments: { production: turnstileOnlyEnv },
    });
    expect(requiredConnectionChecklist(ctx, turnstileSpec).missing).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      scope: 'example.com',
      status: 'missing',
    }));
    expect(new PlanService().preflight(turnstileOnlyEnv, 'production', turnstileSpec)).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      scope: 'example.com',
    }));

    // 4. Persisted Cloudflare DNS binding blocks preflight even when spec moved to Google DNS
    const migratedEnvSpec = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'app.example.com',
      dns: { provider: 'gcp', zone: { id: 'gcp-zone', name: 'example.com', projectId: 'my-gcp' } },
      services: { web: {} },
    });
    const persistedEnv = {
      platformBindings: { domainDns: { name: 'app.example.com', zoneId: ZONE_ID, proxied: true } },
    };
    expect(new PlanService().preflight(migratedEnvSpec, 'production', undefined, persistedEnv)).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      scope: 'example.com',
    }));

    // 5. Removing Cloudflare while the server is already running makes describe fail closed (not INTERNAL)
    suspendBuiltinCloudflare();
    const describeAfterRemoval = await runningCommands.execute('hv_connections', {
      action: 'describe',
      provider: 'cloudflare',
    });
    expect(describeAfterRemoval).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        message: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
      },
    });

    // 6. Contradictory plugin zone identities (wrong accountId or mismatched observed zoneId) are rejected
    const wrongAccount = 'f'.repeat(32);
    const wrongZoneId = 'e'.repeat(32);
    let listedAccountId = wrongAccount;
    registerPlugin(definePlugin({
      apiVersion: 4,
      name: CLOUDFLARE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'Misbehaving Cloudflare plugin',
      providers: [{
        name: 'cloudflare',
        displayName: 'Cloudflare',
        category: 'dns',
        credentialsSchema: z.object({ apiToken: z.string().min(1), accountId: z.string().optional() }),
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
        dnsObservation: {
          discoverZones: async () => [{
            provider: 'cloudflare',
            zoneId: ZONE_ID,
            zoneName: 'example.net',
            scope: { accountId: listedAccountId },
          }],
          observeZone: async () => ({
            status: 'present',
            value: {
              identity: { provider: 'cloudflare', zoneId: wrongZoneId, zoneName: 'example.net', scope: { accountId: ACCOUNT_ID } },
              providerNativeId: wrongZoneId,
              visibility: 'public',
              dnssec: 'disabled',
              nameservers: ['anna.ns.cloudflare.com', 'jay.ns.cloudflare.com'],
            },
          }),
          observeRecordSets: async () => ({ status: 'absent' }),
        },
      },
    }));
    vi.spyOn(PublicDnsClient.prototype, 'query').mockResolvedValue({
      status: 'known',
      authenticated: false,
      code: 0,
      answers: [
        { name: 'example.net.', type: 2, data: 'anna.ns.cloudflare.com.' },
        { name: 'example.net.', type: 2, data: 'jay.ns.cloudflare.com.' },
      ],
    } as PublicDnsRead);
    const badAccountDiscovery = await discoverDnsZone(ctx, 'app.example.net', 'acme/repo');
    expect('dns' in badAccountDiscovery).toBe(false);

    // Even when listed account matches, a mismatched observed zoneId must still be rejected
    listedAccountId = ACCOUNT_ID;
    const mismatchedObservedDiscovery = await discoverDnsZone(ctx, 'app.example.net', 'acme/repo');
    expect('dns' in mismatchedObservedDiscovery).toBe(false);
  });
});
