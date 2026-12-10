import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudflareAdapter } from '../cloudflare.adapter.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeAdapter() {
  const adapter = new CloudflareAdapter();
  adapter.connect({ apiToken: 'cf-test-token' });
  return adapter;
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
        return new Response('not found', { status: 404 });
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
    expect(result.reason).toContain('https://dash.cloudflare.com/acct-456/example.com/dns/records');
    expect(result.reason).toContain('https://dash.cloudflare.com/acct-456/example.com/ssl-tls');
  });

  it('blocks with clear Workers token instructions when Workers Routes returns 403 (#1218)', async () => {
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

    const result = await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com');
    expect(result.ready).toBe(false);
    if (result.ready) throw new Error('Expected missing Workers permission check to fail');
    expect(result.reason).toContain('Workers Routes > Edit');
    expect(result.reason).toContain('Workers Scripts > Edit');
    expect(result.reason).toContain('Account Resources');
    expect(result.reason).toContain('Zone Resources');
  });

  it('blocks with clear Workers token instructions when Account Workers Scripts returns 403 (#1218)', async () => {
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
        return new Response('forbidden', { status: 403 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const result = await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com');
    expect(result.ready).toBe(false);
    if (result.ready) throw new Error('Expected missing Workers Scripts permission check to fail');
    expect(result.reason).toContain('Workers Scripts > Edit');
  });

  it('passes when Workers permissions succeed and the hostname CNAME is proxied', async () => {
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
        return new Response('not found', { status: 404 });
      }
      if (url.includes('/zones/zone-123/dns_records')) {
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [
            { id: 'rec-1', name: 'staging.example.com', type: 'CNAME', content: 'web.up.railway.app', ttl: 1, proxied: true },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    expect(await makeAdapter().checkMaintenanceEdgePrerequisites('staging.example.com')).toEqual({ ready: true });
  });
});
