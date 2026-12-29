import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { dnsEngineBackend, dnsRecordAddress, dnsRecordNativeId } from '../../adapters/dns/tofu/dns-engine.backend.js';
import { DNS_PROVIDER_REQUIREMENTS } from '../../adapters/dns/tofu/provider-pins.js';
import { CloudflareAdapter } from '../../adapters/providers/cloudflare/cloudflare.adapter.js';
import {
  domainRedirectsConfiguration,
  domainRedirectsEngineBackend,
  REDIRECT_ORIGIN_AAAA,
  redirectDnsAddress,
  rulesetAddress,
} from '../../adapters/providers/cloudflare/tofu/domain-redirects.js';
import {
  emailRoutingCatchAllAddress,
  emailRoutingConfiguration,
  emailRoutingDestinationAddress,
  emailRoutingDnsAddress,
  emailRoutingEngineBackend,
  emailRoutingRuleAddress,
} from '../../adapters/providers/cloudflare/tofu/email-routing.js';
import {
  turnstileConfiguration,
  turnstileEngineBackend,
  widgetAddress,
} from '../../adapters/providers/cloudflare/tofu/turnstile-widget.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { observeCloudflareWebDomainDrift } from '../cloudflare-domain-drift.js';
import { requiredConnectionChecklist } from '../spec-connections.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { applyCloudflareDomainRegistration } from '../../domain/services/domain-registration.service.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';

const ZONE_ID = 'a'.repeat(32);
const ACCOUNT_ID = 'b'.repeat(32);
const RECORD_ID = 'c'.repeat(32);
const RULESET_ID = 'd'.repeat(32);
const SITE_KEY = '0x4AAAAAAA1234567890abcd';
const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/legacy-railway-app-v0.1.50', import.meta.url));

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-cf-upgrade-char-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(tempDir, 'state.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Cloudflare pre-extraction upgrade characterization', () => {
  it('pins cloudflare/cloudflare 5.19.1 with exact lock hashes shared across all four OpenTofu backends', () => {
    const pin = DNS_PROVIDER_REQUIREMENTS.cloudflare!;
    expect(pin.source).toBe('cloudflare/cloudflare');
    expect(pin.version).toBe('5.19.1');
    const h1 = pin.lockHashes.filter((hash) => hash.startsWith('h1:'));
    const zh = pin.lockHashes.filter((hash) => hash.startsWith('zh:'));
    expect(h1).toHaveLength(8);
    expect(zh).toHaveLength(9);
    expect(new Set(pin.lockHashes).size).toBe(17);

    // Every Cloudflare OpenTofu backend must share the exact same authoritative pin.
    expect(dnsEngineBackend('cloudflare').providerRequirements.cloudflare).toEqual(pin);
    expect(turnstileEngineBackend.providerRequirements.cloudflare).toEqual(pin);
    expect(emailRoutingEngineBackend.providerRequirements.cloudflare).toEqual(pin);
    expect(domainRedirectsEngineBackend.providerRequirements.cloudflare).toEqual(pin);
  });

  it('preserves deterministic OpenTofu addresses, native IDs, and rendered configs for DNS, Turnstile, Email Routing, and Redirects', () => {
    const zone = {
      provider: 'cloudflare' as const,
      zoneId: ZONE_ID,
      zoneName: 'example.com',
      scope: { accountId: ACCOUNT_ID },
    };

    // 1. DNS native ID, resource address, rendered .tf.json, and auth probe
    const nativeId = dnsRecordNativeId(zone, 'app.example.com', 'CNAME', RECORD_ID);
    expect(nativeId).toBe(`${ZONE_ID}/${RECORD_ID}`);

    const trafficRecord = {
      key: 'web:app.example.com',
      name: 'app.example.com',
      type: 'CNAME' as const,
      ttl: 1,
      proxied: true,
      purpose: 'traffic' as const,
      values: ['origin.example.net'],
      authority: {
        kind: 'managed' as const,
        nativeId,
        existingValues: ['origin.example.net'],
        preserveValues: [],
      },
    };
    const address = dnsRecordAddress(zone, trafficRecord);
    expect(address).toMatch(/^cloudflare_dns_record\.record_[a-f0-9]{24}$/);

    const dnsConfig = dnsEngineBackend('cloudflare').buildConfiguration({ zone, records: [trafficRecord] });
    const dnsTf = dnsConfig.files['dns.tf.json'] as {
      provider: Record<string, unknown>;
      resource: Record<string, Record<string, Record<string, unknown>>>;
    };
    expect(dnsTf.provider).toEqual({ cloudflare: [{}] });
    expect(dnsTf.resource.cloudflare_dns_record[address.split('.')[1]!]).toMatchObject({
      zone_id: ZONE_ID,
      name: 'app.example.com',
      type: 'CNAME',
      ttl: 1,
      proxied: true,
      content: 'origin.example.net',
    });

    const probe = dnsEngineBackend(zone).buildAuthenticationProbe({ projectId: 'unused' });
    const probeTf = probe.files['dns-probe.tf.json'] as {
      data?: Record<string, unknown>;
    };
    expect(probeTf.data).toHaveProperty('cloudflare_zone');

    // 2. Turnstile widget address, prevent_destroy, and adopt import ID
    expect(widgetAddress).toBe('cloudflare_turnstile_widget.website');
    const adoptTurnstile = turnstileConfiguration({
      account: ACCOUNT_ID,
      owner: 'owner/app',
      name: 'Example Widget',
      domains: ['app.example.com'],
      mode: 'managed',
      stage: 'adopt',
      before: { siteKey: SITE_KEY, name: 'Example Widget', domains: ['app.example.com'], mode: 'managed', kept: {}, preservedFingerprint: 'fp-1' },
    });
    expect(adoptTurnstile.imports).toEqual({ [widgetAddress]: `${ACCOUNT_ID}/${SITE_KEY}` });
    const widgetResource = (adoptTurnstile.files['widget.tf.json'] as any).resource.cloudflare_turnstile_widget.website;
    expect(widgetResource.lifecycle).toEqual({ prevent_destroy: true, ignore_changes: 'all' });

    // 3. Email Routing deterministic addresses and provider block
    expect(emailRoutingDnsAddress).toBe('cloudflare_email_routing_dns.zone');
    expect(emailRoutingCatchAllAddress).toBe('cloudflare_email_routing_catch_all.zone');
    const destAddr = emailRoutingDestinationAddress('ops@destination.example');
    const ruleAddr = emailRoutingRuleAddress('support@example.com');
    expect(destAddr).toMatch(/^cloudflare_email_routing_address\.dest_[a-f0-9]{20}$/);
    expect(ruleAddr).toMatch(/^cloudflare_email_routing_rule\.rule_[a-f0-9]{20}$/);
    const emailConfig = emailRoutingConfiguration({
      accountId: ACCOUNT_ID,
      zoneId: ZONE_ID,
      domain: 'example.com',
      dns: { stage: 'create' },
      destinations: [{ email: 'ops@destination.example', stage: 'create' }],
      rules: [{
        alias: 'support@example.com',
        destination: 'ops@destination.example',
        stage: 'create',
        name: 'Forward support@example.com',
        priority: 10,
      }],
      retiredRules: [],
    });
    expect((emailConfig.files['email-routing.tf.json'] as any).provider).toEqual({ cloudflare: [{}] });
    expect(Object.keys(emailConfig.resources)).toEqual(expect.arrayContaining([
      emailRoutingDnsAddress,
      destAddr,
      ruleAddr,
    ]));

    // 4. Domain Redirects deterministic addresses, 100:: origin, and preserved non-Hypervibe rules
    expect(rulesetAddress).toBe('cloudflare_ruleset.redirects');
    const redirDnsAddr = redirectDnsAddress('www.example.com');
    expect(redirDnsAddr).toMatch(/^cloudflare_dns_record\.redirect_[a-f0-9]{20}$/);
    const redirectsConfig = domainRedirectsConfiguration({
      accountId: ACCOUNT_ID,
      zoneId: ZONE_ID,
      zoneName: 'example.com',
      environmentId: 'env-prod-1',
      redirects: [{ from: 'www.example.com', to: 'example.com', statusCode: 301 }],
      preservedRules: [{
        ref: 'custom_rule',
        description: 'Existing user rule',
        enabled: true,
        expression: '(http.host eq "legacy.example.com")',
        action: 'redirect',
      }],
      ruleset: { stage: 'manage', id: RULESET_ID, name: 'default' },
    });
    const redirTf = redirectsConfig.files['domain-redirects.tf.json'] as any;
    expect(redirTf.provider).toEqual({ cloudflare: [{}] });
    expect(redirTf.resource.cloudflare_dns_record[redirDnsAddr.split('.')[1]!]).toMatchObject({
      zone_id: ZONE_ID,
      name: 'www.example.com',
      type: 'AAAA',
      content: REDIRECT_ORIGIN_AAAA,
      proxied: true,
      ttl: 1,
    });
    expect(redirTf.resource.cloudflare_ruleset.redirects.rules).toHaveLength(2);
    expect(redirTf.resource.cloudflare_ruleset.redirects.rules[0].ref).toBe('custom_rule');
  });

  it('preserves Cloudflare provider metadata, legacy env mappings, scoped guidance, requirements checklist, and hv_inspect', async () => {
    const registered = providerRegistry.get('cloudflare');
    expect(registered).toBeDefined();
    expect(registered!.metadata).toMatchObject({
      name: 'cloudflare',
      displayName: 'Cloudflare',
      category: 'dns',
      credentials: {
        defaultScalarKey: 'apiToken',
        hostedMonitoring: { credentialKind: 'cloudflare-api-token', credentialKey: 'apiToken', scope: 'project' },
      },
      lifecycle: {
        dns: { engine: 'opentofu', records: ['A', 'AAAA', 'CNAME', 'TXT', 'CAA', 'MX'] },
      },
    });
    expect(registered!.metadata.credentials?.localEnvInputs?.map((entry) => entry.envKey)).toEqual([
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_REGISTRAR_API_TOKEN',
    ]);
    expect(registered!.inspection).toMatchObject({
      resources: ['zone', 'dns', 'account', 'email-routing'],
      defaultResource: 'zone',
    });

    const ctx = createCommandContext();
    const commands = createCommandRegistry(ctx);

    // Scoped guidance preserves Cloudflare token template URL with query string intact
    const describeRes = await commands.execute('hv_connections', {
      action: 'describe',
      provider: 'cloudflare',
      scope: 'app.example.com',
    });
    expect(describeRes.ok).toBe(true);
    const setupUrl = JSON.stringify(describeRes.data);
    expect(setupUrl).toContain('dash.cloudflare.com/profile/api-tokens');
    expect(setupUrl).toContain('permissionGroupKeys=');

    // Multi-surface upgraded Cloudflare spec stays readable and surfaces Cloudflare in requirements checklist
    const project = ctx.repos.projects.create({
      name: 'cf-multi-surface',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'https://github.com/acme/cf-multi-surface',
    });
    const spec = projectSpecSchema.parse({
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
          services: { web: {} },
          domain: 'example.com',
          dns: {
            provider: 'cloudflare',
            zone: { id: ZONE_ID, name: 'example.com', accountId: ACCOUNT_ID },
          },
          domainRedirects: [{ from: 'www.example.com', to: 'example.com', statusCode: 301 }],
          email: {
            enabled: true,
            forwarding: {
              aliases: { support: 'ops@destination.example' },
            },
          },
          turnstile: {
            cloudflareAccountId: ACCOUNT_ID,
            allowedDomains: ['example.com'],
            siteKeySlot: 'TURNSTILE_SITE_KEY',
            secretKeySlot: 'TURNSTILE_SECRET_KEY',
          },
        },
      },
    });
    new SpecStore().replace(project, spec);

    const specRead = await commands.execute('hv_spec', { project: project.name });
    expect(specRead.ok).toBe(true);

    const missingChecklist = requiredConnectionChecklist(ctx, spec);
    expect(missingChecklist.required).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'missing',
    }));

    // Unverified -> verified transition and bounded hv_inspect read
    const cfConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cf-secret-token', accountId: ACCOUNT_ID }),
    });
    expect(requiredConnectionChecklist(ctx, spec).required).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'unverified',
    }));

    ctx.repos.connections.updateStatus(cfConn.id, 'verified');
    expect(requiredConnectionChecklist(ctx, spec).required).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'verified',
    }));

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/zones?')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{
            id: ZONE_ID,
            name: 'example.com',
            status: 'active',
            paused: false,
            type: 'full',
            name_servers: ['anna.ns.cloudflare.com', 'jay.ns.cloudflare.com'],
            account: { id: ACCOUNT_ID, name: 'Acme' },
          }],
          result_info: { page: 1, per_page: 50, total_pages: 1, total_count: 1 },
        });
      }
      return Response.json({ success: false, errors: [{ code: 404, message: 'Not Found' }] }, { status: 404 });
    }));

    const inspectZones = await commands.execute('hv_inspect', {
      provider: 'cloudflare',
      resource: 'zone',
      scope: 'example.com',
    });
    expect(inspectZones.ok).toBe(true);
    expect(JSON.stringify(inspectZones.data)).toContain(ZONE_ID);
    expect(JSON.stringify(inspectZones)).not.toContain('cf-secret-token');
  });

  it('preserves Registrar pending-attempt polling without issuing a duplicate billable purchase', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'registrar-upgrade', defaultPlatform: 'cloudrun' });
    ctx.repos.environments.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        domainRegistrations: {
          'example.com': {
            attemptId: 'attempt-1',
            provider: 'cloudflare',
            accountId: ACCOUNT_ID,
            state: 'running',
            completed: false,
            workflowCreatedAt: '2026-12-01T10:00:00Z',
          },
        },
      },
    });
    const cfConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({
        apiToken: 'cf-dns-token',
        registrarApiToken: 'cf-registrar-token',
        accountId: ACCOUNT_ID,
      }),
    });
    ctx.repos.connections.updateStatus(cfConn.id, 'verified');

    vi.spyOn(CloudflareAdapter.prototype, 'resolveAccountId').mockResolvedValue(ACCOUNT_ID);
    const pollSpy = vi.spyOn(CloudflareAdapter.prototype, 'getRegistrarRegistrationStatus').mockResolvedValue({
      workflow_id: 'wf-1',
      status: 'running',
      created_at: '2026-12-01T10:00:00Z',
    } as never);
    const purchaseSpy = vi.spyOn(CloudflareAdapter.prototype, 'createRegistrarRegistration');

    const envSpec = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun' },
      services: { web: {} },
      domain: 'example.com',
      domainRegistration: {
        register: true,
        provider: 'cloudflare',
        accountId: ACCOUNT_ID,
        years: 1,
        autoRenew: true,
        privacyMode: 'redaction',
      },
    });

    const result = await applyCloudflareDomainRegistration({
      project,
      envName: 'production',
      environmentSpec: envSpec,
      action: {
        id: 'domain:register:example.com',
        type: 'create',
        resource: { kind: 'domain', name: 'example.com', provider: 'cloudflare' },
        verified: true,
        requiresConfirm: true,
        reason: 'Register domain',
        metadata: { operation: 'cloudflareRegistrarRegistration', accountId: ACCOUNT_ID },
      },
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe('pending');
    expect(pollSpy).toHaveBeenCalledWith(ACCOUNT_ID, 'example.com');
    expect(purchaseSpy).not.toHaveBeenCalled();
  });

  it('preserves frozen Railway v0.1.50 Cloudflare domainDns/email bindings and proxy/SSL drift checks', async () => {
    const legacySpec = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'spec.json'), 'utf8'));
    const legacyBindings = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'bindings.json'), 'utf8'));

    const parsedSpec = projectSpecSchema.parse(legacySpec);
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({
      name: parsedSpec.project,
      defaultPlatform: 'railway',
      gitRemoteUrl: parsedSpec.gitRemoteUrl,
    });
    const prodEnv = ctx.repos.environments.create({
      projectId: project.id,
      name: 'production',
      platformBindings: legacyBindings.environments.production.platformBindings,
    });
    new SpecStore().replace(project, parsedSpec);

    const cfConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cf-legacy-token', accountId: ACCOUNT_ID }),
    });
    ctx.repos.connections.updateStatus(cfConn.id, 'verified');

    const checklist = requiredConnectionChecklist(ctx, parsedSpec);
    expect(checklist.required).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'verified',
    }));

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/zones?')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{ id: ZONE_ID, name: 'legacy-app.example.com', account: { id: ACCOUNT_ID } }],
        });
      }
      if (url.includes('/dns_records')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{
            id: RECORD_ID,
            name: 'legacy-app.example.com',
            type: 'CNAME',
            content: 'web-production.up.railway.app',
            ttl: 1,
            proxied: false,
          }],
        });
      }
      if (url.includes('/settings/ssl')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { id: 'ssl', value: 'flexible' },
        });
      }
      return Response.json({ success: false, errors: [] }, { status: 404 });
    }));

    const drift = await observeCloudflareWebDomainDrift({
      environmentSpec: parsedSpec.environments.production,
      environment: prodEnv,
    });
    expect(drift.checks).toEqual([
      expect.objectContaining({
        hostname: 'legacy-app.example.com',
        proxied: false,
        sslMode: 'flexible',
      }),
    ]);
    expect(drift.warnings.join('\n')).toContain('DNS only');
    expect(drift.warnings.join('\n')).toContain('"flexible"');
    expect(JSON.stringify(drift)).not.toContain('cf-legacy-token');
  });
});
