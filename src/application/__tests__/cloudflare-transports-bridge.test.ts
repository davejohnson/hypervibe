import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { resolveDnsConnection } from '../../adapters/dns-observation/connections.js';
import { registerBuiltinCloudflareBridge } from '../../adapters/providers/cloudflare/builtin-bridge.js';
import {
  AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
  CLOUDFLARE_PLUGIN_PACKAGE,
} from '../../domain/plan/cloudflare-plugin.contract.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import {
  registerBuiltinCloudflareIntegration,
  resolveCloudflareEdgeTransportThroughRegistry,
  resolveCloudflareEmailSessionThroughRegistry,
  type CloudflareEdgeTransport,
} from '../../domain/registry/cloudflare-integration.registry.js';
import { providerRegistry, type RegisteredProvider } from '../../domain/registry/provider.registry.js';
import { resolveCloudflareEmailContext } from '../../domain/services/email-routing.service.js';
import { observeEnvironmentMaintenance } from '../../domain/services/environment-maintenance.service.js';
import { MAINTENANCE_OPERATIONS } from '../../domain/services/maintenance-plan.service.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { definePlugin, registerPlugin, resetPlugins } from '../../plugin/index.js';
import { applyMaintenanceAction } from '../apply-maintenance.js';
import { createCommandContext } from '../context.js';
import * as directHandoff from '../direct-domain-handoff.js';
import { planDomainHandoff } from '../domain-handoff.js';
import { planDomainRedirects } from '../domain-redirects.js';
import { planEmailRouting } from '../email-routing.js';
import * as engineShared from '../engine-shared.js';
import { migrationCutoverReadiness } from '../migration-cutover-readiness.js';
import '../providers.js';
import { planTurnstile } from '../turnstile.js';

const ZONE_ID = 'a'.repeat(32);
const ACCOUNT_ID = 'b'.repeat(32);

let directory: string;
let savedBuiltinProvider: RegisteredProvider | undefined;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-cf-transports-bridge-'));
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

describe('Cloudflare PR 5 transports bridge: DNS observation, Turnstile, Email Routing, Redirects, and Edge', () => {
  it('fails closed cleanly across all five transport seams when the Cloudflare plugin is absent', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({
      name: 'cf-transports-missing',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'https://github.com/acme/cf-transports-missing',
    });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    const conn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cfut_tok', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');

    const envSpec = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      domain: 'example.com',
      dns: { provider: 'cloudflare', zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID } },
      domainRedirects: [{ from: 'www.example.com', to: 'example.com', statusCode: 301 }],
      email: { enabled: true, forwarding: { aliases: { support: 'ops@destination.example' } } },
      turnstile: {
        cloudflareAccountId: ACCOUNT_ID,
        allowedDomains: ['example.com'],
        siteKeySlot: 'TURNSTILE_SITE_KEY',
        secretKeySlot: 'TURNSTILE_SECRET_KEY',
      },
      services: { web: {} },
    });
    const spec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      secrets: {
        TURNSTILE_SITE_KEY: { ownership: 'delegated', environments: ['production'], principal: 'cloudflare' },
        TURNSTILE_SECRET_KEY: { ownership: 'delegated', environments: ['production'], principal: 'cloudflare' },
      },
      environments: { production: envSpec },
    });
    const target = { project, spec, environmentName: 'production', specRevision: 1 };

    suspendBuiltinCloudflare();

    // 1. DNS observation
    const dnsConn = await resolveDnsConnection({
      context: ctx,
      zone: { provider: 'cloudflare', zoneId: ZONE_ID, zoneName: 'example.com', scope: { accountId: ACCOUNT_ID } },
      scopeHints: ['example.com'],
    });
    expect(dnsConn).toMatchObject({ blocked: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`) });

    // 2. Turnstile
    const turnstile = await planTurnstile(ctx, target, 'turnstile');
    expect(turnstile).toMatchObject({ blocked: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`) });

    // 3. Domain Redirects
    const redirects = await planDomainRedirects(ctx, target);
    expect(redirects).toMatchObject({ blocked: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`) });

    // 4. Email Routing (both OpenTofu planner and legacy email context)
    const emailRouting = await planEmailRouting(ctx, target);
    expect(emailRouting).toMatchObject({ blocked: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`) });

    const emailContext = await resolveCloudflareEmailContext('example.com');
    expect(emailContext).toMatchObject({ error: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`) });

    // 5. Maintenance & Edge Worker transport
    const maintenanceObs = await observeEnvironmentMaintenance({
      project,
      environment: env,
      environmentSpec: envSpec,
      hostingAdapter: {},
    });
    expect(maintenanceObs.edge).toMatchObject({ state: 'unknown', reason: 'maintenance_edge_plugin_missing' });

    const edgeApply = await applyMaintenanceAction({
      ctx,
      project,
      environmentName: 'production',
      environmentSpec: envSpec,
      action: {
        id: 'maintenance:production:edge',
        type: 'update',
        resource: { kind: 'maintenance', name: 'example.com', provider: 'cloudflare' },
        verified: true,
        reason: 'Enable maintenance page',
        metadata: {
          operation: MAINTENANCE_OPERATIONS.edgeEnable,
          environmentName: 'production',
          hostname: 'example.com',
        },
      },
    });
    expect(edgeApply).toMatchObject({
      success: false,
      status: 'blocked',
      error: expect.stringContaining(`hypervibe plugin add ${CLOUDFLARE_PLUGIN_PACKAGE}`),
    });
  });

  it('routes DNS observation, Email session, and Edge transports through a registered API v4 plugin and revokes cached transports immediately on removal', async () => {
    suspendBuiltinCloudflare();

    let enabledOnDisk = true;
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
    const observeRecordsSpy = vi.fn(async () => ({ status: 'absent' as const }));
    const findEmailZoneSpy = vi.fn(async () => ({ id: ZONE_ID, name: 'example.com', account: { id: ACCOUNT_ID } }));
    const observeMaintenanceSpy = vi.fn(async () => ({
      state: 'inactive' as const,
      hostname: 'example.com',
      markerVerified: false,
    }));

    const edgeTransport: CloudflareEdgeTransport = {
      observeMaintenanceEdge: observeMaintenanceSpy,
      ensureMaintenanceEdge: async () => ({ success: true, message: 'ok' }),
      removeMaintenanceEdge: async () => ({ success: true, message: 'ok' }),
      prepareTrafficEdge: async (_host, _target, binding) => ({ ...binding, origin: 'https://new.example', targetFingerprint: 'fp' }),
      ensureTrafficEdge: async () => ({ success: true, message: 'ok' }),
      observeTrafficEdge: async () => ({ state: 'inactive', hostname: 'example.com', markerVerified: false }),
      maintenanceContentHash: () => 'hash-1',
    };

    registerPlugin(definePlugin({
      apiVersion: 4,
      name: CLOUDFLARE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'Test Cloudflare transports plugin',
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
          discoverZones: async () => [],
          observeZone: observeZoneSpy,
          observeRecordSets: observeRecordsSpy,
        },
        emailRouting: {
          findZone: findEmailZoneSpy,
          listDnsRecords: async () => [],
          getSettings: async () => ({ id: ZONE_ID, enabled: true, name: 'example.com', status: 'ready' }),
          listAddresses: async () => [],
          listRules: async () => [],
          getCatchAll: async () => ({
            id: 'catchall',
            enabled: false,
            actions: [{ type: 'drop' }],
            matchers: [{ type: 'all' }],
          }),
        },
        edge: async () => ({ transport: edgeTransport, scope: 'example.com' }),
      },
    }), { isEnabledOnDisk: () => enabledOnDisk });

    const ctx = createCommandContext();
    const conn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'plugin-tok', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(conn.id, 'verified');

    // 1. DNS observation routes through plugin transport
    const dnsResolved = await resolveDnsConnection({
      context: ctx,
      zone: { provider: 'cloudflare', zoneId: ZONE_ID, zoneName: 'example.com', scope: { accountId: ACCOUNT_ID } },
      scopeHints: ['example.com'],
    });
    expect('observer' in dnsResolved).toBe(true);
    if ('observer' in dnsResolved) {
      expect((await dnsResolved.observer.observeZone()).status).toBe('present');
      expect((await dnsResolved.observer.observeRecordSets('example.com', 'A')).status).toBe('absent');
    }
    expect(observeZoneSpy).toHaveBeenCalledTimes(1);
    expect(observeRecordsSpy).toHaveBeenCalledTimes(1);

    // 2. Email session routes through plugin transport
    const emailCtx = await resolveCloudflareEmailContext('example.com');
    expect('transport' in emailCtx).toBe(true);
    expect(findEmailZoneSpy).toHaveBeenCalledTimes(1);
    const cachedEmailSession = await resolveCloudflareEmailSessionThroughRegistry(['example.com']);
    expect('transport' in cachedEmailSession).toBe(true);

    // 3. Edge transport routes through plugin transport
    const edgeResolved = await resolveCloudflareEdgeTransportThroughRegistry('example.com');
    expect('transport' in edgeResolved).toBe(true);
    if ('transport' in edgeResolved) {
      expect((await edgeResolved.transport.observeMaintenanceEdge('example.com')).state).toBe('inactive');
    }
    expect(observeMaintenanceSpy).toHaveBeenCalledTimes(1);

    // 4. Out-of-band plugin removal immediately revokes cached DNS, Email, and Edge transports
    enabledOnDisk = false;
    if ('observer' in dnsResolved) {
      expect(() => dnsResolved.observer.observeZone()).toThrow(/no longer active/);
    }
    if ('transport' in cachedEmailSession) {
      expect(() => cachedEmailSession.transport.findZone({ domain: 'example.com', token: 'plugin-tok' })).toThrow(/no longer active/);
    }
    if ('transport' in edgeResolved) {
      expect(() => edgeResolved.transport.observeMaintenanceEdge('example.com')).toThrow(/no longer active/);
    }
    expect(await resolveCloudflareEdgeTransportThroughRegistry('example.com')).toMatchObject({ pluginMissing: true });
    expect(await resolveCloudflareEmailSessionThroughRegistry(['example.com'])).toMatchObject({ pluginMissing: true });
  });

  it('enforces Turnstile core ownership derivation, scoped-over-global Email priority, strict zone account ID, cutover prerequisite checks, and fail-closed forwarder retirement', async () => {
    suspendBuiltinCloudflare();

    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({
      name: 'cf-transport-hardening',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'https://github.com/acme/cf-transport-hardening',
    });
    const prodEnv = ctx.repos.environments.create({ projectId: project.id, name: 'production' });

    // Save BOTH a global token and a hostname-scoped token to test precedence
    const globalConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: null,
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'global-tok', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(globalConn.id, 'verified');
    const scopedConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'mail.example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'scoped-mail-tok', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(scopedConn.id, 'verified');
    const hostConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'host-tok', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(hostConn.id, 'verified');

    const foreignSiteKey = '0x4AAAAAAA1234567890abcd';
    const edgeWithoutPrereqsOrRetire: CloudflareEdgeTransport = {
      observeMaintenanceEdge: async () => ({ state: 'inactive', hostname: 'example.com', markerVerified: false }),
      ensureMaintenanceEdge: async () => ({ success: true, message: 'ok' }),
      removeMaintenanceEdge: async () => ({ success: true, message: 'ok' }),
      prepareTrafficEdge: async (_host, _target, binding) => ({ ...binding, origin: 'https://new.example', targetFingerprint: 'fp' }),
      ensureTrafficEdge: async () => ({ success: true, message: 'ok' }),
      observeTrafficEdge: async () => ({ state: 'inactive', hostname: 'example.com', markerVerified: false }),
    };

    registerPlugin(definePlugin({
      apiVersion: 4,
      name: CLOUDFLARE_PLUGIN_PACKAGE,
      version: '0.1.0',
      description: 'Hardening test Cloudflare plugin',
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
        turnstile: {
          // Deliberately OMIT `owner` on a widget named for another Hypervibe environment!
          listWidgets: async () => [{
            siteKey: foreignSiteKey,
            name: 'Hypervibe staging ffffffffffffffffffffffff',
            domains: ['example.com'],
            mode: 'managed',
            kept: {},
            preservedFingerprint: 'fp',
          }],
          getWidgetPair: async () => ({ siteKey: foreignSiteKey, secret: 'sec' }),
        },
        emailRouting: {
          // Deliberately omit `account` on the returned zone to test strict provider account verification
          findZone: async () => ({ id: ZONE_ID, name: 'mail.example.com' }),
          listDnsRecords: async () => [],
          getSettings: async () => ({ id: ZONE_ID, enabled: true, name: 'mail.example.com', status: 'ready' }),
          listAddresses: async () => [],
          listRules: async () => [],
          getCatchAll: async () => ({ id: 'c', enabled: false, actions: [{ type: 'drop' }], matchers: [{ type: 'all' }] }),
        },
        edge: async () => ({ transport: edgeWithoutPrereqsOrRetire, scope: 'example.com' }),
      },
    }));

    // 1. Scoped credential (mail.example.com) MUST beat global credential even when example.net is tried first
    const emailSession = await resolveCloudflareEmailSessionThroughRegistry(['example.net', 'mail.example.com']);
    expect(emailSession).toMatchObject({ token: 'scoped-mail-tok' });

    // 2. Email Routing rejects a zone missing a provider-confirmed account.id (never falls back to credential accountId)
    const emailCtx = await resolveCloudflareEmailContext('mail.example.com');
    expect(emailCtx).toMatchObject({ error: expect.stringContaining('did not include an account ID') });

    // 3. Turnstile derives ownership in core and rejects adopting a foreign widget whose plugin omitted `owner`
    vi.spyOn(engineShared, 'openTofuEngine').mockResolvedValue({
      inspectState: async () => ({ ok: true, present: false }),
    } as never);
    const turnstileSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      secrets: {
        TURNSTILE_SITE_KEY: { ownership: 'delegated', environments: ['production'], principal: 'cloudflare' },
        TURNSTILE_SECRET_KEY: { ownership: 'delegated', environments: ['production'], principal: 'cloudflare' },
      },
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          domain: 'example.com',
          turnstile: {
            cloudflareAccountId: ACCOUNT_ID,
            existingWidget: foreignSiteKey,
            allowedDomains: ['example.com'],
            siteKeySlot: 'TURNSTILE_SITE_KEY',
            secretKeySlot: 'TURNSTILE_SECRET_KEY',
          },
          services: { web: {} },
        },
      },
    });
    const turnstilePlan = await planTurnstile(
      ctx,
      { project, spec: turnstileSpec, environmentName: 'production', specRevision: 1 },
      'turnstile'
    );
    expect(turnstilePlan).toMatchObject({
      blocked: expect.stringContaining('belongs to another app environment and cannot be adopted'),
    });

    // 4. Cutover readiness blocks when plugin edge transport omits checkMaintenanceEdgePrerequisites
    const gcpEnv = ctx.repos.environments.create({ projectId: project.id, name: 'gcp' });
    const railwaySourceSpec = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      domain: 'example.com',
      services: { web: {} },
    });
    const gcpTargetSpec = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      services: { web: {} },
    });
    vi.spyOn(PlanService.prototype, 'plan').mockResolvedValue({ actions: [], blocked: [] } as never);
    const cutover = await migrationCutoverReadiness(
      project,
      prodEnv,
      railwaySourceSpec,
      gcpEnv,
      gcpTargetSpec,
      'web'
    );
    expect(cutover.problems.some((problem) => problem.includes('cannot verify Worker permissions'))).toBe(true);

    // 5. Domain handoff with retireForwarder=true blocks when plugin omits inspectRetiredForwarder (never silent no-op)
    const review = {
      projectId: project.id,
      targetId: prodEnv.id,
      sourceEnvironment: 'legacy',
      sourceId: 'src-env-1',
      sourceProvider: 'railway',
      providerProjectId: 'rp-1',
      providerEnvironmentId: 're-1',
      sourceService: 'web',
      sourceServiceId: 'svc-1',
      attachmentId: 'att-1',
      targetEnvironment: 'production',
      targetService: 'web',
      hostname: 'example.com',
      dnsConnectionId: hostConn.id,
      zone: { provider: 'cloudflare' as const, zoneId: ZONE_ID, zoneName: 'example.com', scope: { accountId: ACCOUNT_ID } },
      recordId: `${ZONE_ID}/${'c'.repeat(32)}`,
      recordAddress: 'cloudflare_dns_record.record_1',
      verification: [],
      edge: {
        hostname: 'example.com',
        accountId: ACCOUNT_ID,
        zoneId: ZONE_ID,
        routeId: 'route-1',
        scriptName: 'hv-edge-1',
        contentHash: 'hash-1',
        origin: 'https://target.run.app',
        targetFingerprint: 'd'.repeat(64),
      },
    };
    ctx.repos.environments.updatePlatformBindings(prodEnv.id, { directDomain: review });
    const handoffSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          domain: 'example.com',
          dns: { provider: 'cloudflare', zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID } },
          services: { web: {} },
        },
      },
    });
    vi.spyOn(directHandoff, 'inspectDirectHandoff').mockResolvedValue({
      target: ctx.repos.environments.findById(prodEnv.id)!,
      switched: true,
      dns: { pending: false },
    } as never);
    vi.spyOn(directHandoff, 'verifyPublicDirectRoute').mockResolvedValue(undefined);
    const retirePlan = await planDomainHandoff(
      ctx,
      { project, spec: handoffSpec, environmentName: 'production', specRevision: 1 },
      false,
      true
    );
    expect(retirePlan).toMatchObject({
      blocked: [expect.stringContaining('cannot inspect the retired forwarding script')],
    });
  });
});
