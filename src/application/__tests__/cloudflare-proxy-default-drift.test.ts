import { afterEach, describe, expect, it, vi } from 'vitest';
import { environmentSpecSchema } from '../../domain/spec/spec.schema.js';
import { resolveDnsPolicy } from '../../domain/services/dns-policy.service.js';
import { providerDnsRecordShouldBeProxied } from '../../domain/services/domain-dns-records.js';
import { loadCloudflarePluginModule } from '../../test/cloudflare-plugin-fixture.js';
import { registerBuiltinCloudflareIntegration } from '../../domain/registry/cloudflare-integration.registry.js';
import { observeCloudflareWebDomainDrift } from '../cloudflare-domain-drift.js';
import type { Environment } from '../../domain/entities/environment.entity.js';

const cloudflareDns = {
  provider: 'cloudflare' as const,
  zone: { id: 'a'.repeat(32), name: 'example.com', accountId: 'b'.repeat(32) },
};

afterEach(() => {
  registerBuiltinCloudflareIntegration(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Cloudflare managed web domain proxy defaults and drift checks (#1222)', () => {
  it('defaults new managed Cloudflare web domains to proxied unless dns.policy.proxy is off or host requires DNS-only', () => {
    const env = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      domain: 'app.example.com',
      dns: cloudflareDns,
    });

    // New managed Cloudflare web domain defaults to proxied: on.
    expect(resolveDnsPolicy({ environmentSpec: env })).toMatchObject({
      state: 'ready',
      policy: { proxy: 'on' },
    });

    // Explicit opt-out via dns.policy.proxy: "off" keeps DNS-only.
    const optedOut = environmentSpecSchema.parse({
      hosting: { provider: 'railway' },
      domain: 'app.example.com',
      dns: { ...cloudflareDns, policy: { proxy: 'off' } },
    });
    expect(resolveDnsPolicy({ environmentSpec: optedOut })).toMatchObject({
      state: 'ready',
      policy: { proxy: 'off' },
    });

    // Host temporarily requiring DNS-only during initial cert verification keeps proxy off without blocking.
    expect(resolveDnsPolicy({ environmentSpec: env, capabilities: { proxy: false } })).toMatchObject({
      state: 'ready',
      policy: { proxy: 'off' },
    });
  });

  it('proxies web traffic A, AAAA, and CNAME records while keeping verification and non-HTTP records unproxied', () => {
    expect(providerDnsRecordShouldBeProxied({ name: 'app.example.com', type: 'CNAME', value: 'web.up.railway.app', purpose: 'TRAFFIC' }, true)).toBe(true);
    expect(providerDnsRecordShouldBeProxied({ name: 'app.example.com', type: 'A', value: '198.51.100.10', purpose: 'TRAFFIC' }, true)).toBe(true);
    expect(providerDnsRecordShouldBeProxied({ name: 'app.example.com', type: 'AAAA', value: '2001:db8::1', purpose: 'TRAFFIC' }, true)).toBe(true);
    expect(providerDnsRecordShouldBeProxied({ name: 's1._domainkey.example.com', type: 'CNAME', value: 's1.domainkey.u123.wl.sendgrid.net', purpose: 'VERIFICATION' }, true)).toBe(false);
    expect(providerDnsRecordShouldBeProxied({ name: 'example.com', type: 'TXT', value: 'v=spf1 ~all', purpose: 'TRAFFIC' }, true)).toBe(false);
    expect(providerDnsRecordShouldBeProxied({ name: 'example.com', type: 'MX', value: '10 mx.example.net', purpose: 'TRAFFIC' }, true)).toBe(false);
  });

  it('inspects live Cloudflare proxy status and zone SSL/TLS mode via CloudflareAdapter', async () => {
    const { CloudflareAdapter } = await loadCloudflarePluginModule();
    const adapter = new CloudflareAdapter();
    adapter.connect({ apiToken: 'cf-test-token' });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/zones?')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{ id: 'a'.repeat(32), name: 'example.com', account: { id: 'b'.repeat(32) } }],
        });
      }
      if (url.includes('/dns_records')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [
            { id: 'rec-1', name: 'app.example.com', type: 'CNAME', content: 'web.up.railway.app', ttl: 1, proxied: false },
          ],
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
      return Response.json({ success: true, errors: [], messages: [], result: [] });
    }));

    expect(typeof (adapter as unknown as { inspectWebDomainProxyAndSsl?: unknown }).inspectWebDomainProxyAndSsl).toBe('function');
    const observation = await (adapter as unknown as {
      inspectWebDomainProxyAndSsl: (hostname: string) => Promise<{
        proxied: boolean | null;
        sslMode: string;
        dnsUrl: string;
        sslUrl: string;
      }>;
    }).inspectWebDomainProxyAndSsl('app.example.com');

    expect(observation).toMatchObject({
      proxied: false,
      sslMode: 'flexible',
    });
    expect(observation.dnsUrl).toContain('dash.cloudflare.com');
    expect(observation.sslUrl).toContain('ssl-tls');
  });

  it('surfaces actionable unproxied and SSL/TLS drift warnings for managed Cloudflare domains across clouds', async () => {
    const observeWebDomainPosture = vi.fn().mockResolvedValue({
      hostname: 'app.example.com',
      zoneId: 'a'.repeat(32),
      zoneName: 'example.com',
      dnsUrl: 'https://dash.cloudflare.com/b/example.com/dns/records',
      sslUrl: 'https://dash.cloudflare.com/b/example.com/ssl-tls',
      proxied: false,
      sslMode: 'flexible' as const,
    });
    registerBuiltinCloudflareIntegration({
      owner: 'test:cloudflare',
      observeWebDomainPosture,
    });

    const awsEnvSpec = environmentSpecSchema.parse({
      hosting: { provider: 'aws', region: 'us-east-1' },
      domain: 'app.example.com',
      dns: cloudflareDns,
    });
    const boundEnv = {
      id: 'env-1',
      projectId: 'proj-1',
      name: 'production',
      platformBindings: { domainDns: { name: 'app.example.com', proxied: true } },
    } as unknown as Environment;

    const drift = await observeCloudflareWebDomainDrift({ environmentSpec: awsEnvSpec, environment: boundEnv });
    expect(drift.warnings).toHaveLength(2);
    expect(drift.warnings[0]).toContain('DNS only (proxied: false / gray cloud)');
    expect(drift.warnings[0]).toContain('local bindings record proxied: true');
    expect(drift.warnings[1]).toContain('zone encryption mode is "flexible"');

    // Explicit opt-out via dns.policy.proxy="off" suppresses proxy drift checks.
    const optedOut = environmentSpecSchema.parse({
      hosting: { provider: 'aws', region: 'us-east-1' },
      domain: 'app.example.com',
      dns: { ...cloudflareDns, policy: { proxy: 'off' } },
    });
    const noDrift = await observeCloudflareWebDomainDrift({ environmentSpec: optedOut, environment: boundEnv });
    expect(noDrift.warnings).toEqual([]);

    // Healthy DNS-only AWS/Azure domain without explicit proxy-on or recorded proxied: true does NOT warn.
    const dnsOnlyAws = environmentSpecSchema.parse({
      hosting: { provider: 'aws', region: 'us-east-1' },
      domain: 'app.example.com',
      dns: cloudflareDns,
    });
    expect((await observeCloudflareWebDomainDrift({ environmentSpec: dnsOnlyAws })).warnings).toEqual([]);

    // Honors dns.connectionScope and dns.zone scope, never throws when credential decryption fails,
    // and surfaces an honest warning + diagnostic without leaking raw error text.
    const scopedSpec = environmentSpecSchema.parse({
      hosting: { provider: 'aws', region: 'us-east-1' },
      domain: 'app.example.com',
      dns: { ...cloudflareDns, connectionScope: 'org/repo', policy: { proxy: 'on' } },
    });
    const observeFailureSpy = vi.fn().mockImplementation(async () => {
      throw new Error('corrupt key');
    });
    registerBuiltinCloudflareIntegration({
      owner: 'test:cloudflare',
      observeWebDomainPosture: observeFailureSpy,
    });
    const failedDrift = await observeCloudflareWebDomainDrift({ environmentSpec: scopedSpec });
    expect(failedDrift.checks).toEqual([]);
    expect(failedDrift.warnings).toHaveLength(1);
    expect(failedDrift.warnings[0]).toContain('app.example.com');
    expect(failedDrift.warnings[0]).not.toContain('corrupt key');
    expect(failedDrift.diagnostics).toHaveLength(1);
    expect(failedDrift.diagnostics![0]).toMatchObject({
      category: 'unknown',
      provider: 'cloudflare',
      operation: 'observe_domain_drift',
    });
    expect(observeFailureSpy).toHaveBeenCalledWith(expect.objectContaining({
      hostname: 'app.example.com',
      connectionScope: 'org/repo',
    }));
  });
});
