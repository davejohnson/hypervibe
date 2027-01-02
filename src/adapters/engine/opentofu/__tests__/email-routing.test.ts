import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../../../test/imperative-fixture-provider.js';
import '../../../../application/providers.js';
import { createCommandRegistry } from '../../../../application/commands.js';
import { createCommandContext } from '../../../../application/context.js';
import { SqliteAdapter } from '../../../db/sqlite.adapter.js';
import * as emailRoutingTofu from '../../../providers/cloudflare/tofu/email-routing.js';
import { ensureEngineBinary } from '../install.js';
import * as runner from '../runner.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../../../test/cloudflare-plugin-fixture.js';
import { stubFastTestEncryption } from './live-engine.fixture.js';

afterEach(() => {
  unregisterImperativeFixtureProvider('fixture-imperative');
  unregisterCloudflarePluginForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
});

it('uses the pinned Cloudflare provider to enable Email Routing DNS, manage destinations/rules/catch-all, and upgrade legacy bindings', async () => {
  registerImperativeFixtureProvider('fixture-imperative');
  await registerCloudflarePluginForTest();
  const dir = mkdtempSync(path.join(tmpdir(), 'hv-email-routing-contract-'));
  const accountId = 'a'.repeat(32);
  const zoneId = 'b'.repeat(32);
  const legacyZoneId = 'c'.repeat(32);
  const token = 'fixture-cf-email-routing-token';
  const stamp = '2026-01-02T15:01:02.000000Z';

  interface ZoneState {
    domain: string;
    dnsEnabled: boolean;
    rules: Map<string, Record<string, unknown>>;
    catchAll: Record<string, unknown>;
  }

  const zones = new Map<string, ZoneState>([
    [zoneId, {
      domain: 'fresh.example.com',
      dnsEnabled: false,
      rules: new Map(),
      catchAll: {
        id: 'catch-all-fresh',
        tag: 'catch-all-fresh',
        name: 'Default catch-all',
        enabled: false,
        matchers: [{ type: 'all' }],
        actions: [{ type: 'drop' }],
      },
    }],
    [legacyZoneId, {
      domain: 'legacy.example.com',
      dnsEnabled: true,
      rules: new Map([
        ['rule-keep', {
          id: 'rule-keep',
          tag: 'rule-keep',
          name: 'Forward support@legacy.example.com to legacy-owner@example.net',
          enabled: true,
          priority: 0,
          matchers: [{ type: 'literal', field: 'to', value: 'support@legacy.example.com' }],
          actions: [{ type: 'forward', value: ['legacy-owner@example.net'] }],
        }],
        ['rule-old', {
          id: 'rule-old',
          tag: 'rule-old',
          name: 'Forward old@legacy.example.com to legacy-owner@example.net',
          enabled: true,
          priority: 0,
          matchers: [{ type: 'literal', field: 'to', value: 'old@legacy.example.com' }],
          actions: [{ type: 'forward', value: ['legacy-owner@example.net'] }],
        }],
      ]),
      catchAll: {
        id: 'catch-all-legacy',
        tag: 'catch-all-legacy',
        name: 'Catch-all drop',
        enabled: true,
        matchers: [{ type: 'all' }],
        actions: [{ type: 'drop' }],
      },
    }],
  ]);

  const addresses = new Map<string, Record<string, unknown>>([
    ['addr-team', {
      id: 'addr-team',
      tag: 'addr-team',
      email: 'team@example.net',
      verified: stamp,
      created: stamp,
      modified: stamp,
    }],
    ['addr-legacy', {
      id: 'addr-legacy',
      tag: 'addr-legacy',
      email: 'legacy-owner@example.net',
      verified: stamp,
      created: stamp,
      modified: stamp,
    }],
  ]);

  let nextAddressSeq = 1;
  let nextRuleSeq = 1;
  const writes: string[] = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const reply = (result: unknown, code = 200, extra: Record<string, unknown> = {}) => res
      .writeHead(code, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({
        success: code < 400,
        errors: code < 400 ? [] : [{ code: 10000, message: 'Request rejected' }],
        messages: [],
        result,
        ...extra,
      }));

    if (req.headers.authorization !== `Bearer ${token}`) return reply(null, 403);

    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    const body = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {};

    // Zone lookup
    if (req.method === 'GET' && url.pathname === '/client/v4/zones') {
      const name = url.searchParams.get('name');
      const items = [...zones.entries()]
        .filter(([, z]) => !name || z.domain === name)
        .map(([id, z]) => ({
          id,
          name: z.domain,
          status: 'active',
          paused: false,
          type: 'full',
          name_servers: ['ns1.cloudflare.com', 'ns2.cloudflare.com'],
          account: { id: accountId, name: 'Fixture Account' },
        }));
      return reply(items, 200, { result_info: { page: 1, per_page: 50, count: items.length, total_count: items.length, total_pages: items.length ? 1 : 0 } });
    }

    // Account Email Routing destination addresses
    const addrMatch = /^\/client\/v4\/accounts\/([^/]+)\/email\/routing\/addresses(?:\/([^/]+))?$/.exec(url.pathname);
    if (addrMatch) {
      if (addrMatch[1] !== accountId) return reply(null, 403);
      const id = addrMatch[2];
      if (req.method === 'GET' && !id) {
        const list = [...addresses.values()];
        return reply(list, 200, { result_info: { page: 1, per_page: 100, count: list.length, total_count: list.length, total_pages: list.length ? 1 : 0 } });
      }
      if (req.method === 'GET' && id) {
        const found = addresses.get(id);
        return found ? reply(found) : reply(null, 404);
      }
      if (req.method === 'POST' && !id) {
        writes.push(`POST /addresses ${String(body.email)}`);
        const newId = `addr-created-${nextAddressSeq++}`;
        const created = {
          id: newId,
          tag: newId,
          email: String(body.email),
          verified: null,
          created: stamp,
          modified: stamp,
        };
        addresses.set(newId, created);
        return reply(created);
      }
      if (req.method === 'DELETE' && id) {
        writes.push(`DELETE /addresses/${id}`);
        const found = addresses.get(id);
        addresses.delete(id);
        return found ? reply(found) : reply(null, 404);
      }
    }

    // Zone Email Routing settings & DNS
    const settingsMatch = /^\/client\/v4\/zones\/([^/]+)\/email\/routing(\/dns)?$/.exec(url.pathname);
    if (settingsMatch) {
      const z = zones.get(settingsMatch[1]!);
      if (!z) return reply(null, 404);
      const isDns = Boolean(settingsMatch[2]);
      if (req.method === 'GET' && !isDns) {
        return reply({
          id: settingsMatch[1],
          tag: settingsMatch[1],
          name: z.domain,
          enabled: z.dnsEnabled,
          status: z.dnsEnabled ? 'ready' : 'unconfigured',
          created: stamp,
          modified: stamp,
          skip_wizard: false,
        });
      }
      if (req.method === 'GET' && isDns) {
        return reply({
          record: z.dnsEnabled
            ? [{ type: 'MX', name: z.domain, content: 'route1.mx.cloudflare.net', priority: 10, ttl: 1 }]
            : [],
          errors: [],
        });
      }
      if (req.method === 'POST' && isDns) {
        writes.push(`POST /zones/${settingsMatch[1]}/email/routing/dns`);
        z.dnsEnabled = true;
        return reply({
          id: settingsMatch[1],
          tag: settingsMatch[1],
          name: z.domain,
          enabled: true,
          status: 'ready',
          created: stamp,
          modified: stamp,
          skip_wizard: false,
        });
      }
      if (req.method === 'DELETE' && isDns) {
        writes.push(`DELETE /zones/${settingsMatch[1]}/email/routing/dns`);
        z.dnsEnabled = false;
        return reply({ id: settingsMatch[1] });
      }
    }

    // Zone catch-all
    const catchAllMatch = /^\/client\/v4\/zones\/([^/]+)\/email\/routing\/rules\/catch_all$/.exec(url.pathname);
    if (catchAllMatch) {
      const z = zones.get(catchAllMatch[1]!);
      if (!z) return reply(null, 404);
      if (req.method === 'GET') return reply(z.catchAll);
      if (req.method === 'PUT') {
        writes.push(`PUT /zones/${catchAllMatch[1]}/catch_all`);
        z.catchAll = {
          ...z.catchAll,
          name: body.name ?? z.catchAll.name,
          enabled: body.enabled ?? true,
          matchers: body.matchers ?? [{ type: 'all' }],
          actions: body.actions ?? z.catchAll.actions,
        };
        return reply(z.catchAll);
      }
    }

    // Zone rules
    const ruleMatch = /^\/client\/v4\/zones\/([^/]+)\/email\/routing\/rules(?:\/([^/]+))?$/.exec(url.pathname);
    if (ruleMatch) {
      const z = zones.get(ruleMatch[1]!);
      if (!z) return reply(null, 404);
      const ruleId = ruleMatch[2];
      if (req.method === 'GET' && !ruleId) {
        const list = [...z.rules.values()];
        return reply(list, 200, { result_info: { page: 1, per_page: 100, count: list.length, total_count: list.length, total_pages: list.length ? 1 : 0 } });
      }
      if (req.method === 'GET' && ruleId) {
        const found = z.rules.get(ruleId);
        return found ? reply(found) : reply(null, 404);
      }
      if (req.method === 'POST' && !ruleId) {
        writes.push(`POST /zones/${ruleMatch[1]}/rules`);
        const newId = `rule-created-${nextRuleSeq++}`;
        const created = {
          id: newId,
          tag: newId,
          name: body.name ?? '',
          enabled: body.enabled ?? true,
          priority: body.priority ?? 0,
          matchers: body.matchers,
          actions: body.actions,
        };
        z.rules.set(newId, created);
        return reply(created);
      }
      if (req.method === 'PUT' && ruleId) {
        writes.push(`PUT /zones/${ruleMatch[1]}/rules/${ruleId}`);
        const existing = z.rules.get(ruleId);
        if (!existing) return reply(null, 404);
        const updated = { ...existing, ...body, id: ruleId, tag: ruleId };
        z.rules.set(ruleId, updated);
        return reply(updated);
      }
      if (req.method === 'DELETE' && ruleId) {
        writes.push(`DELETE /zones/${ruleMatch[1]}/rules/${ruleId}`);
        const existing = z.rules.get(ruleId);
        z.rules.delete(ruleId);
        return existing ? reply(existing) : reply(null, 404);
      }
    }

    return reply(null, 404);
  });

  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const binary = await ensureEngineBinary();
    if (!binary.ok) throw new Error(binary.error);
    vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
    vi.stubEnv('HYPERVIBE_TOFU_BINARY', binary.binary);

    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === 'api.cloudflare.com' && (init?.method ?? 'GET') === 'GET') {
        return realFetch(endpoint + url.pathname + url.search, { ...init, redirect: 'follow' });
      }
      throw new Error(`Unexpected direct HTTP request in local Cloudflare fixture: ${init?.method ?? 'GET'} ${url.href}`);
    });

    const realConfig = emailRoutingTofu.emailRoutingConfiguration;
    stubFastTestEncryption();
    vi.spyOn(emailRoutingTofu, 'emailRoutingConfiguration').mockImplementation(intent => {
      const config = realConfig(intent);
      const file = config.files['email-routing.tf.json'] as { provider: { cloudflare: Record<string, unknown>[] } };
      file.provider.cloudflare[0]!.base_url = `${endpoint}/client/v4`;
      return config;
    });

    const mirror = process.env.TF_CLI_CONFIG_FILE;
    const realRun = runner.runTofu;
    if (mirror) {
      vi.spyOn(runner, 'runTofu').mockImplementation((cmd, opts) =>
        realRun(cmd, { ...opts, env: { ...opts.env, TF_CLI_CONFIG_FILE: mirror } })
      );
    }

    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(dir, 'state.db')).migrate();
    const ctx = createCommandContext();
    const app = ctx.repos.projects.create({ name: 'mail-app', gitRemoteUrl: 'https://github.com/example/mail-app.git', defaultPlatform: 'cloudrun' });
    for (const scope of ['fresh.example.com', 'legacy.example.com']) {
      const conn = ctx.repos.connections.create({
        provider: 'cloudflare',
        scope,
        credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: token, accountId }),
      });
      ctx.repos.connections.updateStatus(conn.id, 'verified');
    }

    const commands = createCommandRegistry(ctx);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await commands.execute(name, { project: app.name, ...args });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(result.ok, JSON.stringify(result.error)).toBe(true);
      return result.data as { planId: string; confirmActions: string[]; applied?: boolean; receipts?: { status: string; message: string }[]; actions?: Array<{ type: string; change: string }> };
    };

    // 1. Fresh GCP environment: forwarding-only email (no SendGrid!)
    await call('hv_spec', {
      spec: {
        gitRemoteUrl: app.gitRemoteUrl,
        environments: {
          production: {
            hosting: { provider: 'cloudrun', region: 'us-central1' },
            services: { web: {} },
            domain: 'fresh.example.com',
            dns: { provider: 'cloudflare', zone: { id: zoneId, name: 'fresh.example.com', accountId } },
            email: {
              enabled: true,
              forwarding: {
                aliases: { support: 'owner@example.net' },
                catchAll: { action: 'drop' },
              },
            },
          },
          legacy: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: {} },
            domain: 'legacy.example.com',
            email: {
              enabled: true,
              forwarding: {
                aliases: { support: 'legacy-owner@example.net' },
                catchAll: { action: 'drop' },
              },
            },
          },
        },
      },
    });

    // Pass 1 on fresh production: enables Email Routing DNS + creates unverified destination owner@example.net
    const plan1 = await call('hv_plan', { env: 'production', scope: 'email-routing' });
    expect(plan1.confirmActions).toHaveLength(1);
    const apply1 = await call('hv_apply', { planId: plan1.planId, confirmActions: plan1.confirmActions });
    expect(apply1.applied, JSON.stringify(apply1.receipts)).toBe(true);
    expect(apply1.receipts?.[0]?.message).toContain('owner@example.net');
    expect(zones.get(zoneId)!.dnsEnabled).toBe(true);
    expect(zones.get(zoneId)!.rules.size).toBe(0);

    // While owner@example.net is still unverified, planning stops cleanly waiting for verification
    const waiting = await commands.execute('hv_plan', { project: app.name, env: 'production', scope: 'email-routing' });
    expect(waiting.ok).toBe(false);
    expect(waiting.error?.message).toContain('owner@example.net');

    // Simulate user accepting Cloudflare verification email
    for (const addr of addresses.values()) {
      if (addr.email === 'owner@example.net') addr.verified = stamp;
    }

    // Pass 2 on fresh production: creates support@fresh.example.com rule and enables catch-all drop
    const plan2 = await call('hv_plan', { env: 'production', scope: 'email-routing' });
    expect(plan2.confirmActions).toHaveLength(1);
    const apply2 = await call('hv_apply', { planId: plan2.planId, confirmActions: plan2.confirmActions });
    expect(apply2.applied, JSON.stringify(apply2.receipts)).toBe(true);
    expect(zones.get(zoneId)!.rules.size).toBe(1);
    expect(zones.get(zoneId)!.catchAll.enabled).toBe(true);

    // Pass 3: converged noop with zero writes
    const writesBeforeNoop = writes.length;
    const plan3 = await call('hv_plan', { env: 'production', scope: 'email-routing' });
    expect(plan3.confirmActions).toHaveLength(0);
    expect(writes.length).toBe(writesBeforeNoop);

    // 2. Retiring an alias destroys the rule via OpenTofu while retaining the shared destination (prevent_destroy)
    await call('hv_spec', {
      replace: true,
      spec: {
        gitRemoteUrl: app.gitRemoteUrl,
        environments: {
          production: {
            hosting: { provider: 'cloudrun', region: 'us-central1' },
            services: { web: {} },
            domain: 'fresh.example.com',
            dns: { provider: 'cloudflare', zone: { id: zoneId, name: 'fresh.example.com', accountId } },
            email: {
              enabled: true,
              forwarding: {
                aliases: { hello: 'team@example.net' },
                catchAll: { action: 'forward', destination: 'team@example.net' },
              },
            },
          },
          legacy: {
            hosting: { provider: 'fixture-imperative' },
            services: { web: {} },
            domain: 'legacy.example.com',
            email: {
              enabled: true,
              forwarding: {
                aliases: { support: 'legacy-owner@example.net' },
                catchAll: { action: 'drop' },
              },
            },
          },
        },
      },
    });

    const planUpdate = await call('hv_plan', { env: 'production', scope: 'email-routing' });
    expect(planUpdate.confirmActions).toHaveLength(1);
    const applyUpdate = await call('hv_apply', { planId: planUpdate.planId, confirmActions: planUpdate.confirmActions });
    expect(applyUpdate.applied, JSON.stringify(applyUpdate.receipts)).toBe(true);
    // Old support@ rule deleted, hello@ rule created, catch-all updated, and owner@example.net destination NEVER deleted!
    expect([...zones.get(zoneId)!.rules.values()]).toHaveLength(1);
    expect(writes.some(entry => entry.startsWith('DELETE /zones/'))).toBe(true);
    expect(writes.some(entry => entry.startsWith('DELETE /addresses/'))).toBe(false);
    expect([...addresses.values()].some(addr => addr.email === 'owner@example.net')).toBe(true);

    // 3. Upgrade test (DG-137): pre-OpenTofu legacy Railway bindings adopt with ZERO live mutations, then retire removed alias
    const legacyEnv = ctx.repos.environments.create({
      projectId: app.id,
      name: 'legacy',
      platformBindings: {
        provider: 'fixture-imperative',
        email: {
          enabled: true,
          forwarding: {
            dns: { zoneId: legacyZoneId, domain: 'legacy.example.com', enabled: true },
            destinations: { 'legacy-owner@example.net': { externalId: 'addr-legacy', verified: true } },
            aliases: {
              'support@legacy.example.com': { externalId: 'rule-keep', destination: 'legacy-owner@example.net' },
              'old@legacy.example.com': { externalId: 'rule-old', destination: 'legacy-owner@example.net' },
            },
            catchAll: { externalId: 'catch-all-legacy', action: 'drop' },
          },
        },
      },
    });
    expect(legacyEnv.id).toBeTruthy();

    const writesBeforeAdopt = writes.length;
    const legacyAdoptPlan = await call('hv_plan', { env: 'legacy', scope: 'email-routing' });
    expect(legacyAdoptPlan.confirmActions).toHaveLength(1);
    const legacyAdoptApply = await call('hv_apply', { planId: legacyAdoptPlan.planId, confirmActions: legacyAdoptPlan.confirmActions });
    expect(legacyAdoptApply.applied, JSON.stringify(legacyAdoptApply.receipts)).toBe(true);
    // Adoption makes ZERO writes to Cloudflare!
    expect(writes.length).toBe(writesBeforeAdopt);

    // Pass 2 on legacy: now that rule-old is in OpenTofu state and omitted from spec, OpenTofu destroys it!
    const legacyRetirePlan = await call('hv_plan', { env: 'legacy', scope: 'email-routing' });
    expect(legacyRetirePlan.confirmActions).toHaveLength(1);
    const legacyRetireApply = await call('hv_apply', { planId: legacyRetirePlan.planId, confirmActions: legacyRetirePlan.confirmActions });
    expect(legacyRetireApply.applied, JSON.stringify(legacyRetireApply.receipts)).toBe(true);
    expect(zones.get(legacyZoneId)!.rules.has('rule-old')).toBe(false);
    expect(zones.get(legacyZoneId)!.rules.has('rule-keep')).toBe(true);

    // 4. Subdomain refusal: never mutate apex zone Email Routing DNS or catch-all from a subdomain environment
    await call('hv_spec', {
      replace: true,
      spec: {
        gitRemoteUrl: app.gitRemoteUrl,
        environments: {
          staging: {
            hosting: { provider: 'cloudrun', region: 'us-central1' },
            services: { web: {} },
            domain: 'staging.fresh.example.com',
            dns: { provider: 'cloudflare', zone: { id: zoneId, name: 'fresh.example.com', accountId } },
            email: {
              enabled: true,
              forwarding: {
                aliases: { support: 'owner@example.net' },
                catchAll: { action: 'drop' },
              },
            },
          },
        },
      },
    });
    const subdomainBlocked = await commands.execute('hv_plan', { project: app.name, env: 'staging', scope: 'email-routing' });
    expect(subdomainBlocked.ok).toBe(false);
    expect(subdomainBlocked.error?.message).toMatch(/apex domain/i);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 300_000);
