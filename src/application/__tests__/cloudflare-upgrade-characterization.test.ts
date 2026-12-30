import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { dnsEngineBackend, dnsRecordAddress, dnsRecordNativeId } from '../../adapters/dns/tofu/dns-engine.backend.js';
import { DNS_PROVIDER_REQUIREMENTS } from '../../adapters/dns/tofu/provider-pins.js';
import type { CloudflareRegistrarWorkflowStatus as RegistrarWorkflowStatus } from '../../domain/registry/cloudflare-integration.registry.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
  type CloudflarePluginModule,
} from '../../test/cloudflare-plugin-fixture.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
  type SendGridPluginModule,
} from '../../test/sendgrid-plugin-fixture.js';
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
import { planEmail } from '../../domain/services/email-plan.service.js';
import { environmentSpecSchema, projectSpecSchema, type ProjectSpec } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';

const ZONE_ID = 'a'.repeat(32);
const ACCOUNT_ID = 'b'.repeat(32);
const RECORD_ID = 'c'.repeat(32);
const RULESET_ID = 'd'.repeat(32);
const SITE_KEY = '0x4AAAAAAA1234567890abcd';
const ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';
const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/legacy-railway-app-v0.1.50', import.meta.url));

/** Frozen pre-extraction lock hashes for cloudflare/cloudflare 5.19.1 (8 h1 + 9 zh). */
const FROZEN_CLOUDFLARE_LOCK_HASHES = [
  'h1:HkKPMZ/n+QiExkRUSLjGMTGnuIaph+k932LiTp7CKZM=',
  'h1:LicdZu3hugYpWuCAprg2EslbVP0zANnV9n9/2KiOnYc=',
  'h1:VvnqJUTXlbKrB/6X2K9dc7lE3CQj3KX055gr+bMyXsg=',
  'h1:XYVRvCG+auhkY1NnSe6pK7ClqKW5GX8BgUnMQwfC7mQ=',
  'h1:Xf1PHfUfK690caJYZvoudKKBppfleJ6RcqsEQWqKVCw=',
  'h1:i6pbudcLi1X2MVeN9IV3bDeiGWnWhn+v9dMrMzAN+l8=',
  'h1:mopYISyLkUVUwMjJbuPenxIUVDrna1/7ACB1hfMfciU=',
  'h1:xfoTAyKkR12F8nuVC96DwBA2Fva38o5BnYHLXZzmDP4=',
  'zh:0651618000db705564dab5a25322b9d76ea54b7dd78931ed3565497b559babeb',
  'zh:1a7847e9479fb6d21a65ef933ffae1416b1e4b44ca940c0d6c50fc4248cc4a0d',
  'zh:5597cee5854131045eb9f201ae3a70b59c51955d31a647d9616863c746d902cb',
  'zh:580786830d93e35b957754fd4c62d4681a3b19abc28b757e41acba26455663b1',
  'zh:83c4bdfb0e74fd50e56fff3c461d76c1c1ec61af3f679e4de1aa70b5ed05a09f',
  'zh:abb4d1052cee61d80f9cb51e5421e3c118312403afb7104b98bd7e310ac736ee',
  'zh:b0aeeb3d66ea4d719989875e778c477065ba941e3a76e9a8caacc3be08208dd9',
  'zh:e43b4b2dfcec1ce2115f5a5c86042d432deb49bee8eae103eb56d97ea02e2e3b',
  'zh:f809ab383cca0a5f83072981c64208cbd7fa67e986a86ee02dd2c82333221e32',
].sort();

/** Frozen pre-extraction OpenTofu addresses (must never drift across plugin extraction). */
const FROZEN_ADDRESSES = {
  dnsRecord: 'cloudflare_dns_record.record_8d5db229aced24cac9ee9cff',
  turnstileWidget: 'cloudflare_turnstile_widget.website',
  emailRoutingDns: 'cloudflare_email_routing_dns.zone',
  emailRoutingDestination: 'cloudflare_email_routing_address.dest_076f6d36297ef9f8785b',
  emailRoutingRule: 'cloudflare_email_routing_rule.rule_25d4b1bcb69cb114ae4c',
  emailRoutingCatchAll: 'cloudflare_email_routing_catch_all.zone',
  redirectsRuleset: 'cloudflare_ruleset.redirects',
  redirectDns: 'cloudflare_dns_record.redirect_80fc0fb9266db7b83f85',
} as const;

let tempDir: string;
let cloudflarePlugin: CloudflarePluginModule;
let sendgridPlugin: SendGridPluginModule;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-cf-upgrade-char-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(tempDir, 'state.db')).migrate();
  cloudflarePlugin = await registerCloudflarePluginForTest();
  sendgridPlugin = await registerSendGridPluginForTest();
});

afterEach(() => {
  unregisterCloudflarePluginForTest();
  unregisterSendGridPluginForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Cloudflare pre-extraction upgrade characterization', () => {
  it('pins cloudflare/cloudflare 5.19.1 with the exact frozen lock hashes across all four OpenTofu backends', () => {
    const pin = DNS_PROVIDER_REQUIREMENTS.cloudflare!;
    expect(pin.source).toBe('cloudflare/cloudflare');
    expect(pin.version).toBe('5.19.1');
    expect([...pin.lockHashes].sort()).toEqual(FROZEN_CLOUDFLARE_LOCK_HASHES);

    // Every Cloudflare OpenTofu backend must share the exact same authoritative pin.
    for (const backend of [
      dnsEngineBackend('cloudflare'),
      turnstileEngineBackend,
      emailRoutingEngineBackend,
      domainRedirectsEngineBackend,
    ]) {
      const req = backend.providerRequirements.cloudflare!;
      expect(req.source).toBe('cloudflare/cloudflare');
      expect(req.version).toBe('5.19.1');
      expect([...req.lockHashes].sort()).toEqual(FROZEN_CLOUDFLARE_LOCK_HASHES);
    }
  });

  it('preserves exact frozen OpenTofu addresses, native IDs, and rendered configs for DNS, Turnstile, Email Routing, and Redirects', () => {
    const zone = {
      provider: 'cloudflare' as const,
      zoneId: ZONE_ID,
      zoneName: 'example.com',
      scope: { accountId: ACCOUNT_ID },
    };

    // 1. DNS native ID, exact frozen resource address, rendered .tf.json, and auth probe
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
    expect(address).toBe(FROZEN_ADDRESSES.dnsRecord);

    const dnsConfig = dnsEngineBackend('cloudflare').buildConfiguration({ zone, records: [trafficRecord] });
    const dnsTf = dnsConfig.files['dns.tf.json'] as {
      provider: Record<string, unknown>;
      resource: Record<string, Record<string, Record<string, unknown>>>;
    };
    expect(dnsTf.provider).toEqual({ cloudflare: [{}] });
    expect(Object.keys(dnsConfig.resources)).toEqual([FROZEN_ADDRESSES.dnsRecord]);
    expect(dnsTf.resource.cloudflare_dns_record['record_8d5db229aced24cac9ee9cff']).toMatchObject({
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

    // 2. Turnstile widget exact frozen address, prevent_destroy, and adopt import ID
    expect(widgetAddress).toBe(FROZEN_ADDRESSES.turnstileWidget);
    const adoptTurnstile = turnstileConfiguration({
      account: ACCOUNT_ID,
      owner: 'owner/app',
      name: 'Example Widget',
      domains: ['app.example.com'],
      mode: 'managed',
      stage: 'adopt',
      before: { siteKey: SITE_KEY, name: 'Example Widget', domains: ['app.example.com'], mode: 'managed', kept: {}, preservedFingerprint: 'fp-1' },
    });
    expect(adoptTurnstile.imports).toEqual({ [FROZEN_ADDRESSES.turnstileWidget]: `${ACCOUNT_ID}/${SITE_KEY}` });
    expect(Object.keys(adoptTurnstile.resources)).toEqual([FROZEN_ADDRESSES.turnstileWidget]);
    const widgetResource = (adoptTurnstile.files['widget.tf.json'] as any).resource.cloudflare_turnstile_widget.website;
    expect(widgetResource.lifecycle).toEqual({ prevent_destroy: true, ignore_changes: 'all' });

    // 3. Email Routing exact frozen addresses and provider block
    expect(emailRoutingDnsAddress).toBe(FROZEN_ADDRESSES.emailRoutingDns);
    expect(emailRoutingCatchAllAddress).toBe(FROZEN_ADDRESSES.emailRoutingCatchAll);
    expect(emailRoutingDestinationAddress('ops@destination.example')).toBe(FROZEN_ADDRESSES.emailRoutingDestination);
    expect(emailRoutingRuleAddress('support@example.com')).toBe(FROZEN_ADDRESSES.emailRoutingRule);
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
    expect(Object.keys(emailConfig.resources).sort()).toEqual([
      FROZEN_ADDRESSES.emailRoutingDestination,
      FROZEN_ADDRESSES.emailRoutingDns,
      FROZEN_ADDRESSES.emailRoutingRule,
    ].sort());

    // 4. Domain Redirects exact frozen addresses, 100:: origin, and preserved non-Hypervibe rules
    expect(rulesetAddress).toBe(FROZEN_ADDRESSES.redirectsRuleset);
    expect(redirectDnsAddress('www.example.com')).toBe(FROZEN_ADDRESSES.redirectDns);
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
    expect(Object.keys(redirectsConfig.resources).sort()).toEqual([
      FROZEN_ADDRESSES.redirectDns,
      FROZEN_ADDRESSES.redirectsRuleset,
    ].sort());
    expect(redirTf.resource.cloudflare_dns_record['redirect_80fc0fb9266db7b83f85']).toMatchObject({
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

  it('preserves Cloudflare provider metadata, legacy env mappings, scoped guidance, returned multi-surface spec, requirements checklist, and hv_inspect', async () => {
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

    // Multi-surface upgraded Cloudflare spec stays intact through hv_spec round-trip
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
    const returnedSpec = projectSpecSchema.parse((specRead.data as { spec: unknown }).spec);
    expect(returnedSpec.environments.production).toMatchObject({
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
    });

    // Build requirements checklist from the returned spec and verify missing -> unverified -> verified
    const missingChecklist = requiredConnectionChecklist(ctx, returnedSpec);
    expect(missingChecklist.required).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'missing',
      scope: 'example.com',
    }));

    const cfConn = ctx.repos.connections.create({
      provider: 'cloudflare',
      scope: 'example.com',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cf-secret-token', accountId: ACCOUNT_ID }),
    });
    expect(requiredConnectionChecklist(ctx, returnedSpec).required).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'unverified',
    }));

    ctx.repos.connections.updateStatus(cfConn.id, 'verified');
    expect(requiredConnectionChecklist(ctx, returnedSpec).required).toContainEqual(expect.objectContaining({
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

  it('preserves Registrar pending-attempt polling and persisted attempt identity without issuing a duplicate billable purchase', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'registrar-upgrade', defaultPlatform: 'cloudrun' });
    const env = ctx.repos.environments.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        domainRegistrations: {
          'example.com': {
            attemptId: ATTEMPT_ID,
            provider: 'cloudflare',
            accountId: ACCOUNT_ID,
            state: 'in_progress',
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

    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'resolveAccountId').mockResolvedValue(ACCOUNT_ID);
    const workflowStatus: RegistrarWorkflowStatus = {
      completed: false,
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:02:00Z',
      links: { self: `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/registrar/domains/example.com/registration` },
      state: 'in_progress',
    };
    const pollSpy = vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'getRegistrarRegistrationStatus').mockResolvedValue(workflowStatus);
    const purchaseSpy = vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'createRegistrarRegistration');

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
        billable: true,
        reason: 'Register domain',
        metadata: { operation: 'cloudflareRegistrarRegistration', accountId: ACCOUNT_ID },
      },
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe('pending');
    expect(pollSpy).toHaveBeenCalledWith(ACCOUNT_ID, 'example.com');
    expect(purchaseSpy).not.toHaveBeenCalled();

    // Verify persisted attempt identity and in_progress workflow state survive polling intact
    const reloaded = ctx.repos.environments.findById(env.id)!;
    const savedReg = (reloaded.platformBindings.domainRegistrations as Record<string, Record<string, unknown>>)['example.com'];
    expect(savedReg).toMatchObject({
      attemptId: ATTEMPT_ID,
      provider: 'cloudflare',
      accountId: ACCOUNT_ID,
      state: 'in_progress',
      completed: false,
      workflowCreatedAt: '2026-12-01T10:00:00Z',
    });
  });

  it('preserves frozen Railway v0.1.50 Cloudflare domainDns, legacy email.dns reconciliation, and proxy/SSL drift checks', async () => {
    const legacySpec = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'spec.json'), 'utf8'));
    const legacyBindings = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'bindings.json'), 'utf8'));

    const parsedSpec: ProjectSpec = projectSpecSchema.parse(legacySpec);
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
    const sgConn = ctx.repos.connections.create({
      provider: 'sendgrid',
      credentialsEncrypted: ctx.secretStore.encryptObject({ apiKey: 'SG.legacy-key' }),
    });
    ctx.repos.connections.updateStatus(sgConn.id, 'verified');

    const checklist = requiredConnectionChecklist(ctx, parsedSpec);
    expect(checklist.required).toContainEqual(expect.objectContaining({
      provider: 'cloudflare',
      status: 'verified',
    }));

    // 1. Exercise legacy email.dns binding (cf-zone-1 / cf-rec-2) through real planEmail reconciliation
    vi.spyOn(sendgridPlugin.SendGridAdapter.prototype, 'listDomainAuthentications').mockResolvedValue([
      {
        id: 32041236,
        domain: 'legacy-app.example.com',
        subdomain: 'em2',
        username: 'acme',
        default: true,
        legacy: false,
        valid: true,
        dns: {
          dkim1: {
            host: 's1._domainkey.legacy-app.example.com',
            type: 'cname',
            data: 's1.domainkey.u2.wl.sendgrid.net',
            valid: true,
          },
          dkim2: {
            host: 's2._domainkey.legacy-app.example.com',
            type: 'cname',
            data: 's2.domainkey.u2.wl.sendgrid.net',
            valid: true,
          },
          mail_cname: {
            host: 'em2.legacy-app.example.com',
            type: 'cname',
            data: 'u2.wl.sendgrid.net',
            valid: true,
          },
        },
      },
    ]);
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'findZoneByName').mockResolvedValue({
      id: 'cf-zone-1',
      name: 'legacy-app.example.com',
      status: 'active',
      paused: false,
      type: 'full',
      name_servers: ['ns1.cloudflare.com'],
    });
    const listRecordsSpy = vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'listDnsRecords').mockResolvedValue([
      {
        id: 'cf-rec-2',
        zone_id: 'cf-zone-1',
        type: 'CNAME',
        name: 's1._domainkey.legacy-app.example.com',
        content: 's1.domainkey.u2.wl.sendgrid.net',
        proxied: false,
        proxiable: false,
        ttl: 1,
        created_on: '2026-08-05T23:00:00Z',
        modified_on: '2026-08-05T23:00:00Z',
      },
      {
        id: 'cf-rec-3',
        zone_id: 'cf-zone-1',
        type: 'CNAME',
        name: 's2._domainkey.legacy-app.example.com',
        content: 's2.domainkey.u2.wl.sendgrid.net',
        proxied: false,
        proxiable: false,
        ttl: 1,
        created_on: '2026-08-05T23:00:00Z',
        modified_on: '2026-08-05T23:00:00Z',
      },
      {
        id: 'cf-rec-4',
        zone_id: 'cf-zone-1',
        type: 'CNAME',
        name: 'em2.legacy-app.example.com',
        content: 'u2.wl.sendgrid.net',
        proxied: false,
        proxiable: false,
        ttl: 1,
        created_on: '2026-08-05T23:00:00Z',
        modified_on: '2026-08-05T23:00:00Z',
      },
    ]);

    const emailConverged = await planEmail({
      project,
      environmentName: 'production',
      environmentSpec: parsedSpec.environments.production,
      environment: prodEnv,
      observed: null,
    });
    expect(listRecordsSpy).toHaveBeenCalledWith('cf-zone-1');
    const dnsAction = emailConverged.actions.find((action) => action.id === 'email:cloudflare:dns');
    expect(dnsAction).toMatchObject({ type: 'noop', verified: true });

    // Removing the saved record from Cloudflare must produce a DNS update action rather than a silent noop
    listRecordsSpy.mockResolvedValueOnce([]);
    const emailDrifted = await planEmail({
      project,
      environmentName: 'production',
      environmentSpec: parsedSpec.environments.production,
      environment: prodEnv,
      observed: null,
    });
    const driftedDnsAction = emailDrifted.actions.find((action) => action.id === 'email:cloudflare:dns');
    expect(driftedDnsAction?.type).toBe('update');

    // 2. Exercise legacy domainDns (proxied: true) proxy/SSL drift checks
    vi.restoreAllMocks();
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
