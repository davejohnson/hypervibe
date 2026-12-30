import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudflareAdapter } from '../src/cloudflare.adapter.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeAdapter() {
  const adapter = new CloudflareAdapter();
  adapter.connect({ apiToken: 'cf-test-token' });
  return adapter;
}

function scriptNotFoundResponse() {
  return Response.json(
    { success: false, errors: [{ code: 10007, message: 'workers.api.error.script_not_found' }], messages: [], result: null },
    { status: 404 }
  );
}

describe('CloudflareAdapter.checkMaintenanceEdgePrerequisites (#1218, #1220)', () => {
  it('blocks with direct Cloudflare DNS and SSL/TLS links when the hostname CNAME is DNS-only (unproxied) (#1220)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/zones?name=staging.example.com')) {
        return Response.json({ success: true, errors: [], messages: [], result: [] });
      }
      if (url.includes('/zones?name=example.com')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{ id: 'zone-123', name: 'example.com', status: 'active', account: { id: 'acct-456' } }],
        });
      }
      if (url.includes('/zones/zone-123/workers/routes')) {
        return Response.json({ success: true, errors: [], messages: [], result: [] });
      }
      if (url.includes('/accounts/acct-456/workers/scripts/')) {
        return scriptNotFoundResponse();
      }
      if (url.includes('/zones/zone-123/dns_records')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [
            { id: 'rec-1', name: 'staging.example.com', type: 'CNAME', content: 'web.up.railway.app', ttl: 1, proxied: false },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const result = await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com');
    expect(result.ready).toBe(false);
    if (result.ready) throw new Error('Expected unproxied check to fail');
    expect(result.reason).toContain('DNS only');
    expect(result.reason).toContain('dns.policy.proxy="on"');
    expect(result.reason).toContain('https://dash.cloudflare.com/acct-456/example.com/dns/records');
    expect(result.reason).toContain('https://dash.cloudflare.com/acct-456/example.com/ssl-tls');
  });

  it('fails closed when DNS record listing fails or returns no proxied record', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/zones?name=staging.example.com')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/zones?name=example.com')) return Response.json({ success: true, errors: [], messages: [], result: [{ id: 'zone-123', name: 'example.com', status: 'active', account: { id: 'acct-456' } }] });
      if (url.includes('/zones/zone-123/workers/routes')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/accounts/acct-456/workers/scripts/')) return scriptNotFoundResponse();
      if (url.includes('/zones/zone-123/dns_records')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const empty = await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com');
    expect(empty.ready).toBe(false);

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/zones?name=staging.example.com')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/zones?name=example.com')) return Response.json({ success: true, errors: [], messages: [], result: [{ id: 'zone-123', name: 'example.com', status: 'active', account: { id: 'acct-456' } }] });
      if (url.includes('/zones/zone-123/workers/routes')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/accounts/acct-456/workers/scripts/')) return scriptNotFoundResponse();
      if (url.includes('/zones/zone-123/dns_records')) return new Response('forbidden', { status: 403 });
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const failed = await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com');
    expect(failed.ready).toBe(false);
    if (!failed.ready) expect(failed.reason).toContain('Could not verify Cloudflare DNS proxy status');
  });

  it('blocks with clear Workers token instructions and stale-scope cleanup when Workers Routes returns 403 (#1218)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/zones?name=staging.example.com')) {
        return Response.json({ success: true, errors: [], messages: [], result: [] });
      }
      if (url.includes('/zones?name=example.com')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [{ id: 'zone-123', name: 'example.com', status: 'active', account: { id: 'acct-456' } }],
        });
      }
      if (url.includes('/zones/zone-123/workers/routes')) {
        return Response.json({
          success: false,
          errors: [{ code: 10000, message: 'Authentication error' }],
          messages: [],
          result: null,
        }, { status: 403 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const result = await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com', 'staging.example.com');
    expect(result.ready).toBe(false);
    if (result.ready) throw new Error('Expected missing Workers permission check to fail');
    expect(result.reason).toContain('Workers Routes > Edit');
    expect(result.reason).toContain('Workers Scripts > Edit');
    expect(result.reason).toContain('Account Resources');
    expect(result.reason).toContain('Zone Resources');
    expect(result.reason).toContain('name=Hypervibe+DNS+and+domains%3A+example.com');
    expect(result.reason).toContain('action="remove" scope="staging.example.com"');
  });

  it('blocks when Account Workers Scripts returns 403 or an unrelated non-10007 404 (#1218)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/zones?name=staging.example.com')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/zones?name=example.com')) return Response.json({ success: true, errors: [], messages: [], result: [{ id: 'zone-123', name: 'example.com', status: 'active', account: { id: 'acct-456' } }] });
      if (url.includes('/zones/zone-123/workers/routes')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/accounts/acct-456/workers/scripts/')) return new Response('not found', { status: 404 });
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const unrelated404 = await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com');
    expect(unrelated404.ready).toBe(false);
  });

  it('blocks when SSL/TLS mode is Flexible even if the hostname is proxied (#1220)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/zones?name=staging.example.com')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/zones?name=example.com')) return Response.json({ success: true, errors: [], messages: [], result: [{ id: 'zone-123', name: 'example.com', status: 'active', account: { id: 'acct-456' } }] });
      if (url.includes('/zones/zone-123/workers/routes')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/accounts/acct-456/workers/scripts/')) return scriptNotFoundResponse();
      if (url.includes('/zones/zone-123/dns_records')) return Response.json({ success: true, errors: [], messages: [], result: [{ id: 'rec-1', name: 'staging.example.com', type: 'CNAME', content: 'web.up.railway.app', ttl: 1, proxied: true }] });
      if (url.includes('/zones/zone-123/settings/ssl')) return Response.json({ success: true, errors: [], messages: [], result: { id: 'ssl', value: 'flexible' } });
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const result = await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com');
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.reason).toContain('flexible');
      expect(result.reason).toContain('https://dash.cloudflare.com/acct-456/example.com/ssl-tls');
    }
  });

  it('passes when Workers read probes succeed, the hostname CNAME is proxied, and SSL/TLS is Full', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/zones?name=staging.example.com')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/zones?name=example.com')) return Response.json({ success: true, errors: [], messages: [], result: [{ id: 'zone-123', name: 'example.com', status: 'active', account: { id: 'acct-456' } }] });
      if (url.includes('/zones/zone-123/workers/routes')) return Response.json({ success: true, errors: [], messages: [], result: [] });
      if (url.includes('/accounts/acct-456/workers/scripts/')) return scriptNotFoundResponse();
      if (url.includes('/zones/zone-123/dns_records')) return Response.json({ success: true, errors: [], messages: [], result: [{ id: 'rec-1', name: 'staging.example.com', type: 'CNAME', content: 'web.up.railway.app', ttl: 1, proxied: true }] });
      if (url.includes('/zones/zone-123/settings/ssl')) return Response.json({ success: true, errors: [], messages: [], result: { id: 'ssl', value: 'full' } });
      throw new Error(`Unexpected URL: ${url}`);
    }));

    expect(await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com')).toEqual({ ready: true });
  });
});
