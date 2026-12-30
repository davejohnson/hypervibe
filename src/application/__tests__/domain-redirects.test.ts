import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import type {
  CloudflareDnsRecordSummary as CloudflareDnsRecord,
  CloudflareDynamicRedirectRulesetObservation as DynamicRedirectRulesetObservation,
} from '../../domain/registry/cloudflare-integration.registry.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
  type CloudflarePluginModule,
} from '../../test/cloudflare-plugin-fixture.js';
import {
  buildManagedRedirectRule,
  REDIRECT_ORIGIN_AAAA,
  redirectDnsAddress,
  rulesetAddress,
  type DomainRedirectsManagedState,
} from '../../adapters/providers/cloudflare/tofu/domain-redirects.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { createToolContext, type CommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import * as infrastructure from '../infrastructure-engine.js';
import { applyDomainRedirects, planDomainRedirects } from '../domain-redirects.js';
import * as engineShared from '../engine-shared.js';

const accountId = 'a'.repeat(32);
const zoneId = 'b'.repeat(32);
const providerName = 'registry.opentofu.org/cloudflare/cloudflare';

let tempDir: string;
let ctx: CommandContext;
let cloudflarePlugin: CloudflarePluginModule;

function makeSpec(domainRedirects?: Array<{ from: string; to: string; statusCode?: 301 | 302 | 307 | 308 }>) {
  return projectSpecSchema.parse({
    version: 1,
    project: 'billforge',
    environments: {
      production: {
        hosting: { provider: 'cloudrun', region: 'us-central1' },
        services: { web: { workloadKind: 'web' } },
        domains: [{
          domain: 'usebillforge.com',
          service: 'web',
          dns: {
            provider: 'cloudflare',
            zone: { id: zoneId, name: 'usebillforge.com', accountId },
          },
        }],
        ...(domainRedirects ? { domainRedirects } : {}),
      },
    },
  });
}

function createProjectWithCloudflare() {
  const project = ctx.repos.projects.create({ name: 'billforge', defaultPlatform: 'cloudrun' });
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
  ctx.repos.connections.upsertVerifiedBatch([{
    provider: 'cloudflare',
    scope: 'usebillforge.com',
    credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'cfut_test_token', accountId }),
  }]);
  return { project, env };
}

function makeDnsRecord(overrides: Partial<CloudflareDnsRecord> & Pick<CloudflareDnsRecord, 'id' | 'type' | 'name' | 'content' | 'proxied'>): CloudflareDnsRecord {
  return {
    zone_id: zoneId,
    proxiable: true,
    ttl: 1,
    created_on: '2026-01-01T00:00:00Z',
    modified_on: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function mockCloudflare(options: {
  dnsRecords?: CloudflareDnsRecord[];
  ruleset?: DynamicRedirectRulesetObservation;
} = {}) {
  vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'findZoneByName').mockResolvedValue({
    id: zoneId,
    name: 'usebillforge.com',
    status: 'active',
    paused: false,
    type: 'full',
    name_servers: ['ns1.cloudflare.com', 'ns2.cloudflare.com'],
    account: { id: accountId, name: 'Test' },
  });
  vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'listDnsRecords').mockResolvedValue(options.dnsRecords ?? []);
  vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'getDynamicRedirectRuleset').mockResolvedValue(
    options.ruleset ?? { status: 'absent' }
  );
}

function mockOpenTofu(options: {
  state?: DomainRedirectsManagedState;
  shown?: Record<string, unknown>;
  applyOk?: boolean;
}) {
  const applySpy = vi.fn().mockImplementation(async (params: { approvedAddresses: string[] }) => ({
    outcomes: Object.fromEntries(
      params.approvedAddresses.map(address => [address, options.applyOk === false ? 'failed' : 'succeeded'])
    ),
    diagnostics: [],
  }));
  const planSpy = vi.fn().mockImplementation(async (params: {
    verifyPlannedChanges?: (shown: unknown) => boolean;
  }) => {
    const shown = options.shown ?? { errored: false, resource_changes: [] };
    const verified = params.verifyPlannedChanges ? params.verifyPlannedChanges(shown) : true;
    const changes = Array.isArray((shown as { resource_changes?: unknown[] }).resource_changes)
      ? (shown as { resource_changes: Array<{ address: string; change: { actions: string[] } }> }).resource_changes
      : [];
    return {
      ok: verified,
      blockers: [],
      unmanagedDeletes: [],
      actions: changes.map(row => ({
        id: `engine:${row.address}`,
        type: row.change.actions[0] === 'no-op' ? 'noop' : row.change.actions[0] === 'delete' ? 'destroy' : 'create',
        verified: true,
        requiresConfirm: row.change.actions[0] !== 'no-op',
        resource: { kind: 'domain', name: row.address, provider: 'cloudflare-domain-redirects' },
        reason: 'mock',
        metadata: { engineSegment: { provider: 'cloudflare-domain-redirects', addresses: [row.address] } },
      })),
      segment: { provider: 'cloudflare-domain-redirects', partition: 'domain-redirects', stateDigest: 'digest-1' },
    };
  });
  const inspectSpy = vi.fn().mockImplementation(async (params: { project: (value: unknown) => unknown }) => {
    const resources: Array<Record<string, unknown>> = [];
    for (const dns of options.state?.dnsRecords ?? []) {
      resources.push({
        address: dns.address,
        mode: 'managed',
        type: 'cloudflare_dns_record',
        provider_name: providerName,
        values: { id: dns.id, zone_id: zoneId, name: dns.name, type: dns.type, content: dns.content },
      });
    }
    if (options.state?.ruleset) {
      resources.push({
        address: rulesetAddress,
        mode: 'managed',
        type: 'cloudflare_ruleset',
        provider_name: providerName,
        values: { id: options.state.ruleset.id, zone_id: options.state.ruleset.zoneId, rules: options.state.ruleset.rules },
      });
    }
    return {
      ok: true,
      present: resources.length > 0,
      value: params.project({ values: { root_module: { resources } } }),
    };
  });
  vi.spyOn(engineShared, 'openTofuEngine').mockResolvedValue({
    inspectState: inspectSpy,
    plan: planSpy,
    apply: applySpy,
  } as unknown as Exclude<Awaited<ReturnType<typeof engineShared.openTofuEngine>>, { blocked: string }>);
  return { inspectSpy, planSpy, applySpy };
}

beforeEach(async () => {
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hv-domain-redirects-app-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
  cloudflarePlugin = await registerCloudflarePluginForTest();
  ctx = createToolContext();
});

afterEach(() => {
  unregisterCloudflarePluginForTest();
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('Cloudflare domain redirects plan and apply', () => {
  it('guides a normal hosting plan to a separate www review after DNS discovery and HTTPS readiness', async () => {
    const commands = createCommandRegistry(ctx);
    const project = 'store';
    const env = 'shop';
    const hosting = { provider: 'aws' };
    const site = { hosting, services: { storefront: {} }, domain: 'example.org' };
    const dns = { provider: 'cloudflare', zone: { id: zoneId, name: site.domain, accountId } };
    const save = (patch: object) => commands.execute('hv_spec', { project, spec: { environments: { [env]: patch } } });
    expect(await save(site)).toMatchObject({ ok: true });
    expect(await save({ dns })).toMatchObject({ ok: true });
    const plan = () => commands.execute('hv_plan', { project, env });
    const native = vi.spyOn(infrastructure, 'planInfrastructureEngine');
    const observed = (status: 'pending' | 'serving') => native.mockResolvedValue({
      planRunId: 'hosting', specRevision: 2, environmentName: env, actions: [], warnings: [],
      confirmActions: [], customDomains: [{ name: site.domain, status }],
    } as never);
    observed('pending');
    const pending = await plan();
    expect(pending, JSON.stringify(pending.error)).toMatchObject({ ok: true, hint: expect.stringContaining('pending') });
    expect(pending.data).not.toHaveProperty('suggestedCall');
    observed('serving');
    const ready = await plan();
    expect(ready).toMatchObject({ ok: true, data: { suggestedCall: {
      command: 'hv_plan', input: { project, env, scope: 'domain-redirects' },
    } }, agentInstruction: { action: 'continue' } });
    expect(ready.hint).toContain('www.example.org');
    const review = await commands.execute('hv_plan', { project, env, scope: 'domain-redirects' });
    expect(review.error?.message).toContain('No verified Cloudflare connection matches example.org');
    expect(await save({ domainRedirects: [] })).toMatchObject({ ok: true });
    const disabled = await plan();
    expect(disabled).toMatchObject({ ok: true });
    expect(disabled.data).not.toHaveProperty('suggestedCall');
    expect(JSON.stringify(disabled)).not.toContain('www.example.org');
  });

  it.each(['explicit', 'default'])('plans, applies, and verifies the %s www redirect when converged', async mode => {
    const { project, env } = createProjectWithCloudflare();
    const spec = makeSpec(mode === 'explicit' ? [{ from: 'www.usebillforge.com', to: 'usebillforge.com', statusCode: 301 }] : undefined);
    const dnsAddr = redirectDnsAddress('www.usebillforge.com');
    const managedRule = buildManagedRedirectRule(env.id, { from: 'www.usebillforge.com', to: 'usebillforge.com', statusCode: 301 });

    mockCloudflare();
    const { applySpy } = mockOpenTofu({
      shown: {
        errored: false,
        resource_changes: [
          {
            address: dnsAddr,
            mode: 'managed',
            type: 'cloudflare_dns_record',
            provider_name: providerName,
            change: {
              actions: ['create'],
              before: null,
              after: { zone_id: zoneId, name: 'www.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA, proxied: true },
            },
          },
          {
            address: rulesetAddress,
            mode: 'managed',
            type: 'cloudflare_ruleset',
            provider_name: providerName,
            change: {
              actions: ['create'],
              before: null,
              after: { zone_id: zoneId, kind: 'zone', phase: 'http_request_dynamic_redirect', rules: [managedRule] },
            },
          },
        ],
      },
    });

    const planned = await planDomainRedirects(ctx, { project, spec, specRevision: 1, environmentName: 'production' });
    expect('blocked' in planned).toBe(false);
    if ('blocked' in planned) return;
    expect(planned.actions[0]!.type).toBe('create');
    expect(planned.actions[0]!.reason).toContain('www.usebillforge.com → https://usebillforge.com (301)');
    expect(applySpy).not.toHaveBeenCalled();
    expect(planned.confirmActions).toEqual([planned.actions[0]!.id]);

    const applied = await applyDomainRedirects(
      ctx,
      { project, spec, specRevision: 1, environmentName: 'production' },
      planned.planId,
      planned.confirmActions
    );
    expect(applied.success).toBe(true);
    expect(applySpy).toHaveBeenCalledTimes(1);

    const updatedEnv = ctx.repos.environments.findById(env.id)!;
    expect(updatedEnv.platformBindings.domainRedirects).toEqual({
      zoneId,
      zoneName: 'usebillforge.com',
      accountId,
      routes: [{
        from: 'www.usebillforge.com',
        to: 'usebillforge.com',
        statusCode: 301,
        dnsAddress: dnsAddr,
      }],
    });

    // Once converged, re-planning returns a noop verified action.
    mockOpenTofu({
      state: {
        dnsRecords: [{ address: dnsAddr, id: 'rec-1', name: 'www.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA }],
        ruleset: { id: 'c'.repeat(32), zoneId },
      },
      shown: {
        errored: false,
        resource_changes: [
          {
            address: dnsAddr,
            mode: 'managed',
            type: 'cloudflare_dns_record',
            provider_name: providerName,
            change: {
              actions: ['no-op'],
              before: { zone_id: zoneId, name: 'www.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA, proxied: true },
              after: { zone_id: zoneId, name: 'www.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA, proxied: true },
            },
          },
          {
            address: rulesetAddress,
            mode: 'managed',
            type: 'cloudflare_ruleset',
            provider_name: providerName,
            change: {
              actions: ['no-op'],
              before: { zone_id: zoneId, kind: 'zone', phase: 'http_request_dynamic_redirect', rules: [managedRule] },
              after: { zone_id: zoneId, kind: 'zone', phase: 'http_request_dynamic_redirect', rules: [managedRule] },
            },
          },
        ],
      },
    });
    mockCloudflare({
      dnsRecords: [makeDnsRecord({ id: 'rec-1', type: 'AAAA', name: 'www.usebillforge.com', content: REDIRECT_ORIGIN_AAAA, proxied: true })],
      ruleset: {
        status: 'present',
        ruleset: {
          id: 'c'.repeat(32),
          name: 'default',
          kind: 'zone',
          phase: 'http_request_dynamic_redirect',
          rules: [{
            ref: String(managedRule.ref),
            description: String(managedRule.description),
            enabled: true,
            expression: String(managedRule.expression),
            action: 'redirect',
            action_parameters: managedRule.action_parameters as Record<string, unknown>,
          }],
        },
      },
    });
    const verified = await planDomainRedirects(ctx, { project, spec, specRevision: 1, environmentName: 'production' });
    expect('blocked' in verified).toBe(false);
    if ('blocked' in verified) return;
    expect(verified.actions[0]!.type).toBe('noop');
    expect(verified.confirmActions).toEqual([]);
  });

  it('blocks with an actionable pre-filled Cloudflare token URL when Single Redirect permission is missing (403)', async () => {
    const { project } = createProjectWithCloudflare();
    const spec = makeSpec([{ from: 'www.usebillforge.com', to: 'usebillforge.com' }]);
    mockCloudflare({ ruleset: { status: 'forbidden', message: 'Authentication error' } });
    mockOpenTofu({});

    const planned = await planDomainRedirects(ctx, { project, spec, specRevision: 1, environmentName: 'production' });
    expect('blocked' in planned).toBe(true);
    if (!('blocked' in planned)) return;
    expect(planned.blocked).toContain('Single Redirect > Edit');
    expect(planned.blocked).toContain('dynamic_redirect');
    expect(planned.blocked).toContain(`accountId=${accountId}`);
    expect(planned.blocked).toContain(`zoneId=${zoneId}`);
    expect(planned.blocked).toContain('hv_connections provider="cloudflare" action="connect" scope="usebillforge.com"');
  });

  it('refuses to plan a default against a zone from another account', async () => {
    const { project } = createProjectWithCloudflare();
    const spec = makeSpec();
    mockCloudflare();
    spec.environments.production.domains![0]!.dns = {
      provider: 'cloudflare', zone: { id: zoneId, name: 'usebillforge.com', accountId: 'f'.repeat(32) },
    };
    const { planSpy } = mockOpenTofu({});
    const planned = await planDomainRedirects(ctx, { project, spec, specRevision: 1, environmentName: 'production' });
    expect(planned).toMatchObject({ blocked: expect.stringMatching(/zone.*could not be verified/i) });
    expect(planSpy).not.toHaveBeenCalled();
  });

  it.each(['explicit', 'default'])('blocks the %s redirect when unmanaged DNS or a redirect rule claims the hostname', async mode => {
    const { project } = createProjectWithCloudflare();
    const spec = makeSpec(mode === 'explicit' ? [{ from: 'www.usebillforge.com', to: 'usebillforge.com' }] : undefined);
    mockOpenTofu({});

    mockCloudflare({
      dnsRecords: [makeDnsRecord({ id: 'existing-dns', type: 'CNAME', name: 'www.usebillforge.com', content: 'old.host.example', proxied: false })],
    });
    const dnsBlocked = await planDomainRedirects(ctx, { project, spec, specRevision: 1, environmentName: 'production' });
    expect('blocked' in dnsBlocked).toBe(true);
    if ('blocked' in dnsBlocked) {
      expect(dnsBlocked.blocked).toContain('unmanaged DNS record for www.usebillforge.com');
    }

    mockCloudflare({
      dnsRecords: [],
      ruleset: {
        status: 'present',
        ruleset: {
          id: 'c'.repeat(32),
          name: 'default',
          kind: 'zone',
          phase: 'http_request_dynamic_redirect',
          rules: [{
            ref: 'manual_rule',
            expression: '(http.host eq "www.usebillforge.com")',
            action: 'redirect',
          }],
        },
      },
    });
    const ruleBlocked = await planDomainRedirects(ctx, { project, spec, specRevision: 1, environmentName: 'production' });
    expect('blocked' in ruleBlocked).toBe(true);
    if ('blocked' in ruleBlocked) {
      expect(ruleBlocked.blocked).toContain('unmanaged Single Redirect rule matching www.usebillforge.com');
    }
  });

  it('keeps a wildcard serving www until the user deliberately redirects it', async () => {
    const { project } = createProjectWithCloudflare();
    mockCloudflare({ dnsRecords: [makeDnsRecord({ id: 'wildcard', type: 'A', name: '*.usebillforge.com', content: '192.0.2.1', proxied: true })] });
    const { planSpy } = mockOpenTofu({});
    const planned = await planDomainRedirects(ctx, { project, spec: makeSpec(), specRevision: 1, environmentName: 'production' });
    expect(planned).toMatchObject({ blocked: expect.stringContaining('*.usebillforge.com') });
    expect(planSpy).not.toHaveBeenCalled();
  });

  it('directs a zone move to the existing retirement workflow', async () => {
    const { project, env } = createProjectWithCloudflare();
    ctx.repos.environments.updatePlatformBindings(env.id, {
      domainRedirects: { zoneId: 'd'.repeat(32), zoneName: 'previous.org', accountId },
    });
    mockCloudflare();
    const { planSpy } = mockOpenTofu({});
    const planned = await planDomainRedirects(ctx, { project, spec: makeSpec(), specRevision: 2, environmentName: 'production' });
    expect(planned).toMatchObject({ blocked: expect.stringMatching(/previous.org.*domainRedirects.*\[\]/) });
    expect(planSpy).not.toHaveBeenCalled();
  });

  it.each(['rules', 'wildcard'])('rejects apply when live Cloudflare %s change after plan approval', async change => {
    const { project, env } = createProjectWithCloudflare();
    const spec = makeSpec(change === 'rules' ? [{ from: 'www.usebillforge.com', to: 'usebillforge.com' }] : undefined);
    const dnsAddr = redirectDnsAddress('www.usebillforge.com');
    const managedRule = buildManagedRedirectRule(env.id, { from: 'www.usebillforge.com', to: 'usebillforge.com', statusCode: 301 });

    mockCloudflare();
    const { applySpy } = mockOpenTofu({
      shown: {
        errored: false,
        resource_changes: [
          {
            address: dnsAddr,
            mode: 'managed',
            type: 'cloudflare_dns_record',
            provider_name: providerName,
            change: {
              actions: ['create'],
              before: null,
              after: { zone_id: zoneId, name: 'www.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA, proxied: true },
            },
          },
          {
            address: rulesetAddress,
            mode: 'managed',
            type: 'cloudflare_ruleset',
            provider_name: providerName,
            change: {
              actions: ['create'],
              before: null,
              after: { zone_id: zoneId, kind: 'zone', phase: 'http_request_dynamic_redirect', rules: [managedRule] },
            },
          },
        ],
      },
    });

    const planned = await planDomainRedirects(ctx, { project, spec, specRevision: 1, environmentName: 'production' });
    expect('blocked' in planned).toBe(false);
    if ('blocked' in planned) return;

    mockCloudflare(change === 'wildcard' ? {
      dnsRecords: [makeDnsRecord({ id: 'wildcard', type: 'CNAME', name: '*.usebillforge.com', content: 'old.example.org', proxied: false })],
    } : {
      ruleset: {
        status: 'present',
        ruleset: {
          id: 'e'.repeat(32),
          name: 'default',
          kind: 'zone',
          phase: 'http_request_dynamic_redirect',
          rules: [{ ref: 'other_rule', expression: '(http.host eq "blog.usebillforge.com")', action: 'redirect' }],
        },
      },
    });

    const applied = await applyDomainRedirects(
      ctx,
      { project, spec, specRevision: 1, environmentName: 'production' },
      planned.planId,
      planned.confirmActions
    );
    expect(applied.success).toBe(false);
    expect(applySpy).not.toHaveBeenCalled();
    expect(applied.receipts[0]?.message).toContain(change === 'rules' ? 'changed since this plan was prepared' : '*.usebillforge.com');
  });

  function retirement(change = 'empty list') {
    const { project, env } = createProjectWithCloudflare();
    const dnsAddr = redirectDnsAddress('www.usebillforge.com');
    ctx.repos.environments.updatePlatformBindings(env.id, {
      domainRedirects: {
        zoneId,
        zoneName: 'usebillforge.com',
        accountId,
        routes: [{ from: 'www.usebillforge.com', to: 'usebillforge.com', statusCode: 301, dnsAddress: dnsAddr }],
      },
    });

    const specWithoutRedirects = makeSpec(change === 'root removed' ? undefined : []);
    if (change === 'root removed') delete specWithoutRedirects.environments.production.domains;
    const preserved = change === 'shared ruleset'
      ? [{ id: 'blog-1', ref: 'blog', enabled: false, expression: '(http.host eq "blog.usebillforge.com")', action: 'redirect' }] : [];
    const managedRule = buildManagedRedirectRule(env.id, { from: 'www.usebillforge.com', to: 'usebillforge.com', statusCode: 301 });
    const record = makeDnsRecord({ id: 'rec-1', type: 'AAAA', name: 'www.usebillforge.com', content: REDIRECT_ORIGIN_AAAA, proxied: true });
    const rule = {
      id: change === 'missing rule ID' ? '' : 'rule-1', ref: String(managedRule.ref), description: String(managedRule.description),
      enabled: true, expression: String(managedRule.expression),
      action: 'redirect', action_parameters: managedRule.action_parameters as Record<string, unknown>,
    };
    const ruleset = {
      id: 'c'.repeat(32), name: 'default', kind: 'zone', phase: 'http_request_dynamic_redirect', rules: [...preserved, rule],
    };
    const records = [record];
    mockCloudflare({ dnsRecords: records, ruleset: { status: 'present', ruleset } });
    const beforeDns = { id: 'rec-1', zone_id: zoneId, name: 'www.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA, proxied: true };
    // The pinned provider emits null optional fields that are omitted by the API.
    const beforeRuleset = { id: ruleset.id, zone_id: zoneId, kind: 'zone', phase: 'http_request_dynamic_redirect',
      rules: [...structuredClone(preserved), { ...rule, action_parameters: { ...rule.action_parameters, from_list: null } }] };
    const afterRules = structuredClone(preserved);
    const { applySpy } = mockOpenTofu({
      state: {
        dnsRecords: [{ address: dnsAddr, id: 'rec-1', name: 'www.usebillforge.com', type: 'AAAA', content: REDIRECT_ORIGIN_AAAA }],
        ruleset: { id: 'c'.repeat(32), zoneId, rules: structuredClone(ruleset.rules) },
      },
      shown: {
        errored: false,
        resource_changes: [
          {
            address: dnsAddr,
            mode: 'managed',
            type: 'cloudflare_dns_record',
            provider_name: providerName,
            change: {
              actions: ['delete'],
              before: beforeDns,
              after: null,
            },
          },
          {
            address: rulesetAddress,
            mode: 'managed',
            type: 'cloudflare_ruleset',
            provider_name: providerName,
            change: {
              actions: [preserved.length ? 'update' : 'delete'],
              before: beforeRuleset,
              after: preserved.length ? { zone_id: zoneId, kind: 'zone', phase: 'http_request_dynamic_redirect', rules: afterRules } : null,
            },
          },
        ],
      },
    });

    const target = { project, spec: specWithoutRedirects, specRevision: 2, environmentName: 'production' };
    return { target, env, record, records, rule, ruleset, applySpy, preserved, beforeDns, beforeRuleset, afterRules };
  }

  it('refuses to remove a rule without its native ID', async () => {
    const { target } = retirement('missing rule ID');
    expect(await planDomainRedirects(ctx, target)).toHaveProperty('blocked');
  });

  it('refuses a removal plan that would enable an unrelated redirect', async () => {
    const { target, afterRules } = retirement('shared ruleset');
    afterRules[0]!.enabled = true;
    expect(await planDomainRedirects(ctx, target)).toHaveProperty('blocked');
  });

  it.each(['live DNS', 'live rule', 'plan DNS', 'plan content', 'plan rule', 'plan ruleset'])(
    'refuses a new removal review with mismatched %s', async change => {
      const { target, record, rule, beforeDns, beforeRuleset } = retirement();
      switch (change) {
        case 'live DNS': record.name = 'store.usebillforge.com'; break;
        case 'live rule': rule.expression = '(http.host eq "store.usebillforge.com")'; break;
        case 'plan DNS': beforeDns.id = 'rec-2'; break;
        case 'plan content': beforeDns.content = '2001:db8::1'; break;
        case 'plan rule': beforeRuleset.rules[0]!.expression = '(http.host eq "store.usebillforge.com")'; break;
        case 'plan ruleset': beforeRuleset.id = 'd'.repeat(32); break;
      }
      expect(await planDomainRedirects(ctx, target)).toHaveProperty('blocked');
    });

  it('requires a fresh review for an older removal saved without live evidence', async () => {
    const { target, applySpy } = retirement();
    // Feed the original private review shape through normal encryption and approval.
    const encrypt = ctx.secretStore.encryptObject.bind(ctx.secretStore);
    vi.spyOn(ctx.secretStore, 'encryptObject').mockImplementationOnce(value => {
      const old = structuredClone(value) as { intent?: { observed?: unknown } };
      if (old.intent) delete old.intent.observed;
      return encrypt(old);
    });
    const plan = await planDomainRedirects(ctx, target);
    if ('blocked' in plan) throw new Error(plan.blocked);
    const applied = await applyDomainRedirects(ctx, target, plan.planId, plan.confirmActions);
    expect(applySpy).not.toHaveBeenCalled();
    expect(applied.receipts[0]?.message).toContain('hv_plan scope="domain-redirects"');
    const fresh = await planDomainRedirects(ctx, target);
    if ('blocked' in fresh) throw new Error(fresh.blocked);
    expect((await applyDomainRedirects(ctx, target, fresh.planId, fresh.confirmActions)).success).toBe(true);
    expect(applySpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    'repurposed DNS', 'new address', 'proxy disabled', 'record gone', 'changed host', 'changed destination',
    'replacement rule', 'replacement ruleset', 'disabled rule', 'shared rule changed',
  ])('stops a stale removal before apply and keeps the binding for %s', async change => {
    const { target, env, record, records, rule, ruleset, applySpy } = retirement(change === 'shared rule changed' ? 'shared ruleset' : undefined);
    const planned = await planDomainRedirects(ctx, target);
    if ('blocked' in planned) throw new Error(planned.blocked);
    const binding = ctx.repos.environments.findById(env.id)!.platformBindings.domainRedirects;
    switch (change) {
      case 'repurposed DNS': record.name = 'store.usebillforge.com'; break;
      case 'new address': record.content = '2001:db8::1'; break;
      case 'proxy disabled': record.proxied = false; break;
      case 'record gone': records.pop(); break;
      case 'changed host': rule.expression = '(http.host eq "store.usebillforge.com")'; break;
      case 'shared rule changed': ruleset.rules[0]!.enabled = true; break;
      case 'changed destination': rule.action_parameters = { from_value: { target_url: { value: 'https://store.usebillforge.com' } } }; break;
      case 'replacement rule': rule.id = 'rule-2'; break;
      case 'replacement ruleset': ruleset.id = 'd'.repeat(32); break;
      case 'disabled rule': rule.enabled = false; break;
    }
    const applied = await applyDomainRedirects(ctx, target, planned.planId, planned.confirmActions);
    expect(applySpy).not.toHaveBeenCalled();
    expect(applied.success).toBe(false);
    expect(applied.receipts[0]?.message).toContain('hv_plan scope="domain-redirects"');
    expect(ctx.repos.environments.findById(env.id)!.platformBindings.domainRedirects).toEqual(binding);
  });

  it.each(['empty list', 'root removed', 'shared ruleset'])('retires only managed redirects with %s', async change => {
    const { target, env, preserved, record, records } = retirement(change);
    const { project, spec: specWithoutRedirects } = target;
    const planned = await planDomainRedirects(ctx, { project, spec: specWithoutRedirects, specRevision: 2, environmentName: 'production' });
    expect('blocked' in planned).toBe(false);
    if ('blocked' in planned) return;
    expect(planned.actions[0]!.type).toBe('destroy');

    // Neither unrelated traffic nor a provider timestamp changes the approved removal.
    record.modified_on = '2026-12-12T12:00:00Z';
    records.push({ ...record, id: 'unrelated', name: 'shop.usebillforge.com', content: '2001:db8::2' });
    const applied = await applyDomainRedirects(
      ctx,
      { project, spec: specWithoutRedirects, specRevision: 2, environmentName: 'production' },
      planned.planId,
      planned.confirmActions
    );
    expect(applied.success).toBe(true);
    const binding = ctx.repos.environments.findById(env.id)!.platformBindings.domainRedirects;
    if (!preserved.length) {
      expect(binding).toBeUndefined();
      return;
    }
    const next = makeSpec();
    next.environments.production.domains = [{ domain: 'next.org',
      dns: { provider: 'cloudflare', zone: { id: 'd'.repeat(32), name: 'next.org', accountId } } }];
    const moved = await planDomainRedirects(ctx, { project, spec: next, specRevision: 3, environmentName: 'production' });
    expect(moved).toMatchObject({ blocked: expect.stringMatching(/shared.*usebillforge.com/i) });
    expect(binding).toMatchObject({ zoneId, routes: [] });
  });
});
