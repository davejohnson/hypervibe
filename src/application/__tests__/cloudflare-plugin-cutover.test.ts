import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { HttpDnsObserver } from '../../adapters/dns-observation/http-observer.js';
import {
  AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
  CLOUDFLARE_PLUGIN_PACKAGE,
} from '../../domain/plan/cloudflare-plugin.contract.js';
import {
  getActiveCloudflareIntegration,
  hasActiveCloudflareIntegration,
  registerBuiltinCloudflareIntegration,
} from '../../domain/registry/cloudflare-integration.registry.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { getConnectionGuidance } from '../../domain/services/connection-guidance.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import {
  getPluginConnectHandler,
  installPlugin,
  loadConfiguredPlugins,
  removePlugin,
  resetPlugins,
} from '../../plugin/index.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { launchEnvironment } from '../launch.js';
import * as gcpBootstrap from '../../domain/services/gcp-bootstrap.service.js';
import '../providers.js';
import { requiredConnectionChecklist } from '../spec-connections.js';
import { createPluginConnectContext } from '../../plugin/index.js';
import { loadCloudflarePluginModule } from '../../test/cloudflare-plugin-fixture.js';

const ZONE_ID = 'a'.repeat(32);
const ACCOUNT_ID = 'b'.repeat(32);
const CLOUDFLARE_PLUGIN_DIR = path.resolve(process.cwd(), 'plugins/cloudflare');

let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-cf-cutover-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', dataDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(dataDir, 'state.db')).migrate();
  resetPlugins();
  registerBuiltinCloudflareIntegration(undefined);
});

afterEach(() => {
  resetPlugins();
  registerBuiltinCloudflareIntegration(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('Cloudflare PR 6 opt-in plugin cutover', () => {
  it('ships core without built-in Cloudflare while native GCP, AWS, and Azure DNS work with zero plugins', async () => {
    expect(providerRegistry.has('cloudflare')).toBe(false);
    expect(hasActiveCloudflareIntegration()).toBe(false);
    expect(getPluginConnectHandler('cloudflare')).toBeUndefined();
    expect(getConnectionGuidance('cloudflare')).toBeUndefined();

    // Built-in HttpDnsObserver refuses Cloudflare (moved to @hypervibe/plugin-cloudflare) while keeping GCP/Azure.
    const cfObs = await new HttpDnsObserver(
      { provider: 'cloudflare', zoneId: ZONE_ID, zoneName: 'example.com', scope: { accountId: ACCOUNT_ID } },
      'synthetic-token',
      vi.fn()
    ).observeZone();
    expect(cfObs.status).toBe('unknown');

    const ctx = createCommandContext();
    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'zero-plugin-multi-cloud',
      environments: {
        gcp: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          domain: 'gcp.example.com',
          dns: { provider: 'gcp', zone: { id: 'gcp-zone', name: 'example.com', projectId: 'my-gcp' } },
          services: { web: {} },
        },
        aws: {
          hosting: { provider: 'aws', region: 'us-east-1' },
          domain: 'aws.example.com',
          dns: { provider: 'aws', zone: { id: 'Z123456', name: 'example.com', accountId: '123456789012' } },
          services: { web: {} },
        },
        azure: {
          hosting: { provider: 'azure', region: 'eastus' },
          domain: 'az.example.com',
          dns: {
            provider: 'azure',
            zone: {
              id: '/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/dns/providers/Microsoft.Network/dnsZones/example.com',
              name: 'example.com',
              subscriptionId: '11111111-1111-4111-8111-111111111111',
              resourceGroup: 'dns',
            },
          },
          services: { web: {} },
        },
      },
    });
    const checklist = requiredConnectionChecklist(ctx, spec);
    expect(checklist.required.some((entry) => entry.provider === 'cloudflare')).toBe(false);
    expect(checklist.required.some((entry) => entry.status === 'plugin_missing')).toBe(false);
  });

  it('guides existing Cloudflare repos through plugin_missing -> install -> verified recovery -> live removal without losing credentials', async () => {
    const ctx = createCommandContext();
    const commands = createCommandRegistry(ctx);
    const project = ctx.repos.projects.create({ name: 'cf-upgrade-e2e', defaultPlatform: 'cloudrun' });
    const spec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        production: environmentSpecSchema.parse({
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          domain: 'app.example.com',
          dns: { provider: 'cloudflare', zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID } },
          services: { web: {} },
        }),
      },
    });
    new SpecStore().replace(project, spec);

    // Pre-extraction encrypted Cloudflare credentials remain safely stored in SQLite.
    const saved = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cfut_saved_before_upgrade', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(saved.id, 'verified');

    // 1. Before installing plugin: requirements show plugin_missing; connect/inspect fail closed with pluginMissing.
    const missingReqs = await commands.execute('hv_connections', { view: 'requirements', project: project.name });
    expect(missingReqs.ok).toBe(true);
    const missingNeeds = (missingReqs.data as { connections: Array<{ provider: string; status: string; guidance?: string }> }).connections;
    expect(missingNeeds.find((entry) => entry.provider === 'cloudflare')).toMatchObject({
      provider: 'cloudflare',
      status: 'plugin_missing',
      guidance: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
    });

    const connectWithoutPlugin = await commands.execute('hv_connections', {
      provider: 'cloudflare',
      action: 'connect',
      scope: 'example.com',
    });
    expect(connectWithoutPlugin).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        details: { pluginMissing: true, package: CLOUDFLARE_PLUGIN_PACKAGE },
      },
    });

    const inspectWithoutPlugin = await commands.execute('hv_inspect', {
      provider: 'cloudflare',
      resource: 'zone',
      scope: 'example.com',
    });
    expect(inspectWithoutPlugin).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        details: { pluginMissing: true, package: CLOUDFLARE_PLUGIN_PACKAGE },
      },
    });

    // 2. Install real built @hypervibe/plugin-cloudflare via plugin loader.
    const installed = await installPlugin(CLOUDFLARE_PLUGIN_DIR, { dataDir });
    expect(installed.plugin.name).toBe(CLOUDFLARE_PLUGIN_PACKAGE);
    expect(installed.plugin.apiVersion).toBe(4);
    resetPlugins();
    const loaded = await loadConfiguredPlugins({ dataDir });
    expect(loaded.loaded.map((plugin) => plugin.name)).toContain(CLOUDFLARE_PLUGIN_PACKAGE);
    expect(loaded.failed).toEqual([]);

    expect(providerRegistry.has('cloudflare')).toBe(true);
    expect(hasActiveCloudflareIntegration()).toBe(true);
    expect(getActiveCloudflareIntegration()?.providerPin).toEqual(AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN);
    expect(getPluginConnectHandler('cloudflare')?.pluginName).toBe(CLOUDFLARE_PLUGIN_PACKAGE);
    expect(getConnectionGuidance('cloudflare', { scope: 'example.com' })?.setupUrl).toContain('dash.cloudflare.com');

    // 3. Saved pre-extraction credentials immediately resolve as verified; hv_inspect works live.
    const restoredReqs = await commands.execute('hv_connections', { view: 'requirements', project: project.name });
    expect(restoredReqs.ok).toBe(true);
    const restoredNeeds = (restoredReqs.data as { connections: Array<{ provider: string; status: string }> }).connections;
    expect(restoredNeeds.find((entry) => entry.provider === 'cloudflare')).toMatchObject({
      provider: 'cloudflare',
      status: 'verified',
    });

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('/zones')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{ id: ZONE_ID, name: 'example.com', status: 'active', paused: false, type: 'full', name_servers: ['ns1.cloudflare.com'], account: { id: ACCOUNT_ID } }],
          result_info: { page: 1, total_pages: 1, per_page: 50, total_count: 1 },
        });
      }
      return Response.json({ success: true, errors: [], messages: [], result: [] });
    }));
    const inspected = await commands.execute('hv_inspect', {
      provider: 'cloudflare',
      resource: 'zone',
      scope: 'example.com',
    });
    expect(inspected).toMatchObject({
      ok: true,
      data: {
        provider: 'cloudflare',
        observation: 'present',
        zone: { id: ZONE_ID, name: 'example.com' },
      },
    });

    // 4. Removing the plugin revokes capabilities immediately while keeping stale credentials removable.
    const removed = await removePlugin(CLOUDFLARE_PLUGIN_PACKAGE, { dataDir });
    expect(removed.removed).toBe(true);
    expect(providerRegistry.has('cloudflare')).toBe(false);
    expect(hasActiveCloudflareIntegration()).toBe(false);
    expect(getPluginConnectHandler('cloudflare')).toBeUndefined();

    const afterRemoveInspect = await commands.execute('hv_inspect', {
      provider: 'cloudflare',
      resource: 'zone',
      scope: 'example.com',
    });
    expect(afterRemoveInspect).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED',
        details: { pluginMissing: true, package: CLOUDFLARE_PLUGIN_PACKAGE },
      },
    });

    // Saved connection remains removable even after uninstalling the plugin.
    const removedConn = await commands.execute('hv_connections', {
      action: 'remove',
      provider: 'cloudflare',
      scope: 'example.com',
    });
    expect(removedConn.ok).toBe(true);
  });

  it('blocks launch before GCP bootstrap when Cloudflare plugin is missing, preserves asia.example.com and scrubs glpat- in form links, rejects impossible calendar dates, and guards concurrent rotation during connect checks', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'cf-launch-early-block', defaultPlatform: 'cloudrun' });
    const spec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        production: environmentSpecSchema.parse({
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          domain: 'app.example.com',
          dns: { provider: 'cloudflare', zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID } },
          services: { web: {} },
        }),
      },
    });
    new SpecStore().replace(project, spec);

    // 1. Launch fails closed BEFORE requesting or running GCP bootstrap when plugin is absent.
    const bootstrapSpy = vi.spyOn(gcpBootstrap, 'runGcpBootstrap');
    const launched = await launchEnvironment(ctx, {
      project,
      spec,
      specRevision: 1,
      environmentName: 'production',
    });
    expect(launched).toMatchObject({
      status: 'blocked',
      message: expect.stringContaining(CLOUDFLARE_PLUGIN_PACKAGE),
    });
    expect(bootstrapSpy).not.toHaveBeenCalled();

    // 2. Install plugin and verify form-link redaction + asia.example.com preservation.
    await installPlugin(CLOUDFLARE_PLUGIN_DIR, { dataDir });
    const { CloudflareAdapter } = await loadCloudflarePluginModule();
    const entry = getPluginConnectHandler('cloudflare')!;
    const connectCtx = createPluginConnectContext(ctx, entry.pluginName, entry.allowedProviders);

    const asiaUrl = await new Promise<string>((resolve) => {
      const serveSpy = vi.spyOn(connectCtx, 'servePastePage').mockImplementationOnce(async (params) => {
        resolve(params.spec.link?.url ?? '');
        return { status: 'waiting', provider: 'cloudflare', scope: 'example.com', url: 'http://127.0.0.1:1/connect/x', message: 'Waiting' };
      });
      void entry.provider.connect!(connectCtx, { scope: 'asia.example.com' }).finally(() => serveSpy.mockRestore());
    });
    expect(new URL(asiaUrl).searchParams.get('name')).toBe('Hypervibe DNS and domains: asia.example.com');

    const gitlabLeakUrl = await new Promise<string>((resolve) => {
      const serveSpy = vi.spyOn(connectCtx, 'servePastePage').mockImplementationOnce(async (params) => {
        resolve(params.spec.link?.url ?? '');
        return { status: 'waiting', provider: 'cloudflare', scope: 'example.com', url: 'http://127.0.0.1:1/connect/x', message: 'Waiting' };
      });
      void entry.provider.connect!(connectCtx, {
        scope: 'glpat-secret1234567890abcd',
        context: { project: 'glpat-secret1234567890abcd' },
      }).finally(() => serveSpy.mockRestore());
    });
    expect(gitlabLeakUrl).not.toContain('glpat-secret1234567890abcd');

    // 3. Registrar active-registration check rejects impossible calendar dates (2025-02-29).
    const adapter = new CloudflareAdapter();
    adapter.connect({ apiToken: 'cfut_calendar_test' });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      success: true,
      errors: [],
      messages: [],
      result: {
        domain_name: 'example.com',
        status: 'active',
        created_at: '2025-02-29T00:00:00Z',
        expires_at: '2030-01-01T00:00:00Z',
      },
    })));
    expect(await adapter.hasActiveRegistrarRegistration(ACCOUNT_ID, 'example.com')).toBe(false);

    // 4. Concurrent rotation during zone/Workers verification cannot be overwritten by stale connect submission.
    const existingConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cfut_initial_token' }),
    });
    ctx.repos.connections.updateStatus(existingConn.id, 'verified');

    vi.spyOn(CloudflareAdapter.prototype, 'verify').mockResolvedValue({ success: true });
    vi.spyOn(CloudflareAdapter.prototype, 'findZoneByName').mockImplementation(async () => {
      // Simulate another process rotating the saved Cloudflare token mid-verification.
      ctx.repos.connections.updateCredentials(
        existingConn.id,
        ctx.secretStore.encryptObject({ apiToken: 'cfut_newer_rotated_token' })
      );
      return {
        id: ZONE_ID,
        name: 'example.com',
        status: 'active',
        paused: false,
        type: 'full',
        name_servers: ['ns1.cloudflare.com'],
      };
    });
    vi.spyOn(CloudflareAdapter.prototype, 'listRecords').mockResolvedValue([]);
    vi.spyOn(CloudflareAdapter.prototype, 'observeMaintenanceEdge').mockResolvedValue({
      state: 'inactive',
      hostname: 'app.example.com',
      markerVerified: false,
    });

    let acceptFn: ((token: string) => Promise<{ ok: true; message: string } | { ok: false; error: string }>) | undefined;
    vi.spyOn(connectCtx, 'servePastePage').mockImplementationOnce(async (params) => {
      acceptFn = params.accept;
      return { status: 'waiting', provider: 'cloudflare', scope: 'example.com', url: 'http://127.0.0.1:1/connect/x', message: 'Waiting' };
    });
    await entry.provider.connect!(connectCtx, { scope: 'app.example.com' });
    expect(acceptFn).toBeTypeOf('function');
    const acceptOutcome = await acceptFn!('cfut_stale_submission_token');
    expect(acceptOutcome).toMatchObject({
      ok: false,
      error: expect.stringContaining('changed during verification'),
    });
    const persisted = ctx.repos.connections.findByProviderAndScope('cloudflare', 'example.com')!;
    expect(ctx.secretStore.decryptObject<{ apiToken: string }>(persisted.credentialsEncrypted).apiToken)
      .toBe('cfut_newer_rotated_token');
  });
});
