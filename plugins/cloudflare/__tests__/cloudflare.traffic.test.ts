import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { CloudflareAdapter } from '../src/cloudflare.adapter.js';

// Synthetic transport fixtures; request semantics are sourced from Cloudflare's
// Workers Request/fetch contracts. Execute the uploaded program as the boundary.
// https://developers.cloudflare.com/workers/runtime-apis/request/
// https://developers.cloudflare.com/workers/runtime-apis/fetch/
describe('Cloudflare retained maintenance route traffic handoff', () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup() {
    const hostname = 'app.example.com';
    const adapter = new CloudflareAdapter();
    adapter.connect({ apiToken: 'synthetic-token', accountId: 'account-1' });
    vi.spyOn(adapter, 'resolveZoneScope').mockResolvedValue({ accountId: 'account-1', zoneId: 'zone-1' });
    const binding = {
      hostname, accountId: 'account-1', zoneId: 'zone-1', routeId: 'route-1',
      scriptName: `hv-maintenance-${createHash('sha256').update(hostname).digest('hex').slice(0, 20)}`,
      contentHash: adapter.maintenanceContentHash(hostname),
    };
    let source = '';
    const routes = [{ id: binding.routeId, pattern: `${hostname}/*`, script: binding.scriptName }];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/workers/routes') && !init?.method?.match(/PUT|POST|DELETE/)) {
        return Response.json({ success: true, result: routes });
      }
      if (url.includes('/workers/scripts/') && init?.method === 'PUT') {
        source = String(init.body);
        return new Response('');
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return { adapter, hostname, binding, routes, fetchMock, source: () => source };
  }

  it('replaces only the owned script and forwards requests to the reviewed HTTPS origin', async () => {
    const fixture = setup();
    const target = { origin: 'https://target-123.run.app', targetFingerprint: 'target-identity' };
    const result = await fixture.adapter.ensureTrafficEdge(fixture.hostname, target, fixture.binding);
    expect(result.success).toBe(true);
    expect(result.data?.binding).toMatchObject({ ...fixture.binding, ...target, contentHash: expect.any(String) });
    expect((result.data?.binding as { contentHash: string }).contentHash).not.toBe(fixture.binding.contentHash);
    expect(fixture.fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
    let handler: (event: { request: Request; respondWith(value: Promise<Response>): void }) => void;
    const originFetch = vi.fn(async (_request: Request) => new Response('target', { status: 201 }));
    runInNewContext(fixture.source(), {
      addEventListener: (_kind: string, callback: typeof handler) => { handler = callback; },
      URL, Request, Response, Headers, fetch: originFetch,
    });
    const request = new Request(`https://${fixture.hostname}/save?a=1`, {
      method: 'POST', body: 'payload', headers: { Host: fixture.hostname, 'X-Forwarded-Host': 'spoofed.example' },
    });
    let response!: Promise<Response>;
    handler!({ request, respondWith: (value) => { response = value; } });
    expect((await response).status).toBe(201);
    const forwarded = originFetch.mock.calls[0]![0];
    expect(forwarded.url).toBe(`${target.origin}/save?a=1`);
    expect(forwarded.method).toBe('POST');
    expect(await forwarded.text()).toBe('payload');
    expect(forwarded.redirect).toBe('manual');
    expect(forwarded.headers.get('host')).toBe('target-123.run.app');
    expect(forwarded.headers.get('x-forwarded-host')).toBe(fixture.hostname);
    expect(forwarded.headers.get('x-forwarded-proto')).toBe('https');

    handler!({ request: new Request(`https://${fixture.hostname}/.well-known/hypervibe-traffic`), respondWith: (value) => { response = value; } });
    const marker = await response;
    expect(marker.status).toBe(204);
    expect(marker.headers.get('x-hypervibe-traffic')).toBe((result.data?.binding as { contentHash: string }).contentHash);
    expect(originFetch).toHaveBeenCalledOnce();

    originFetch.mockRejectedValueOnce(new Error('TLS failed'));
    handler!({ request: new Request(`https://${fixture.hostname}/`), respondWith: (value) => { response = value; } });
    expect((await response).status).toBe(503);
  });

  it.each(['http://target.example', 'https://user:pass@target.example', 'https://app.example.com', 'https://target.example/path'])('rejects unsafe origin %s before any mutation', async origin => {
    const fixture = setup();
    const result = await fixture.adapter.ensureTrafficEdge(fixture.hostname, { origin, targetFingerprint: 'target' }, fixture.binding);
    expect(result.success).toBe(false);
    expect(fixture.fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('does not recreate a missing route or change a different scoped binding', async () => {
    const fixture = setup();
    fixture.routes.splice(0);
    const result = await fixture.adapter.ensureTrafficEdge(fixture.hostname, {
      origin: 'https://target.run.app', targetFingerprint: 'target',
    }, fixture.binding);
    expect(result.success).toBe(false);
    expect(fixture.fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it.each(['success', 'refused', 'lost-response'] as const)('withdraws only the reviewed route and recovers a %s reply', async outcome => {
    const f = setup();
    const target = { origin: 'https://target.run.app', targetFingerprint: 'target' };
    const established = await f.adapter.ensureTrafficEdge(f.hostname, target, f.binding);
    const binding = established.data!.binding as typeof f.binding & typeof target;
    const mutations: string[] = [];
    f.fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'DELETE') {
        mutations.push(url);
        expect(url.endsWith('/zones/zone-1/workers/routes/route-1')).toBe(true);
        if (outcome === 'refused') return Response.json({ success: false, errors: [{ code: 10000, message: 'denied' }] }, { status: 403 });
        f.routes.splice(0);
        if (outcome === 'lost-response') throw Error('Connection closed.');
        return Response.json({ success: true, result: null });
      }
      return Response.json({ success: true, result: url.endsWith('/zones/zone-1') ? { id: 'zone-1', account: { id: 'account-1' } } : f.routes });
    });
    expect((await f.adapter.withdrawTrafficRoute(binding)).success).toBe(outcome === 'success');
    if (outcome === 'lost-response') expect((await f.adapter.withdrawTrafficRoute(binding)).success).toBe(true);
    expect(mutations).toHaveLength(1);
    expect(f.routes).toHaveLength(outcome === 'refused' ? 1 : 0);
  });

  it.each(['removed','unknown','changed','another-route','custom-domain','binding','schedule','workers-dev','in-use','partial-routes','partial-subdomain','referenced','ambiguous-404'] as const)('retires only an unused reviewed forwarding script (%s)', async scenario => {
    const f = setup(), target = { origin: 'https://target.run.app', targetFingerprint: 'target' };
    const binding = await f.adapter.prepareTrafficEdge(f.hostname, target, f.binding);
    await f.adapter.ensureTrafficEdge(f.hostname, target, f.binding);
    let present = true, deletes = 0;
    const zone = { id: f.binding.zoneId, account: { id: f.binding.accountId } };
    const list = (result: unknown) => Response.json({ success: true, result });
    f.fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/zones/zone-1')) return list(zone);
      if (url.pathname.endsWith('/workers/' + binding.scriptName)) return list({ id: 'native-id', name: binding.scriptName, references: {
        domains: scenario==='custom-domain'?[{}]:[], workers: scenario==='referenced'?[{}]:[], queues: [], dispatch_namespace_outbounds: [], durable_objects: [],
      } });
      if (url.pathname.endsWith('/services/' + binding.scriptName + '/environments/production/routes')) {
        if (scenario === 'partial-routes') return Response.json({ success: true, result: [], result_info: { total_count: 1 } });
        return list(scenario === 'another-route' ? [{ pattern: 'other.example.com/*', script: binding.scriptName }] : []);
      }
      if (url.pathname.endsWith('/settings')) return list({ bindings: scenario === 'binding' ? [{}] : [] });
      if (url.pathname.endsWith('/schedules')) return list({ schedules: scenario === 'schedule' ? [{}] : [] });
      if (url.pathname.endsWith('/subdomain')) return list({ enabled: scenario === 'workers-dev', ...(scenario !== 'partial-subdomain' && { previews_enabled: false }) });
      if (!url.pathname.endsWith('/scripts/' + binding.scriptName)) throw new Error('Unexpected call');
      if (init?.method === 'DELETE') {
        expect(url.searchParams.get('force')).toBe('false');
        deletes++;
        if (scenario === 'in-use') return new Response(null, {status: 409});
        present = false; throw Error('lost response');
      }
      if (scenario === 'ambiguous-404') return new Response('missing path', {status:404});
      return present ? new Response(scenario === 'changed' ? 'changed' : f.source(), {status: scenario === 'unknown' ? 403 : 200}) : Response.json({success:false,errors:[{code:10007}]},{status:404});
    });
    if (scenario === 'removed') {
      await f.adapter.deleteRetiredForwarder(binding);
      await f.adapter.deleteRetiredForwarder(binding);
      expect(deletes).toBe(1);
    } else {
      await expect(f.adapter.deleteRetiredForwarder(binding)).rejects.toThrow();
      expect(deletes).toBe(scenario === 'in-use' ? 1 : 0);
      expect(present).toBe(true);
    }
  });

  it('observes the public routing marker without writes and restores the page on the same route', async () => {
    const fixture = setup();
    const target = { origin: 'https://target.run.app', targetFingerprint: 'target' };
    const result = await fixture.adapter.ensureTrafficEdge(fixture.hostname, target, fixture.binding);
    const binding = result.data?.binding as typeof fixture.binding & typeof target;
    fixture.fetchMock.mockImplementation(async (input, init) => {
      if (String(input).startsWith(`https://${fixture.hostname}/`)) {
        return new Response(null, { status: 204, headers: { 'X-Hypervibe-Traffic': binding.contentHash } });
      }
      if (init?.method === 'PUT') return new Response('');
      return Response.json({ success: true, result: fixture.routes });
    });
    fixture.fetchMock.mockClear();
    await expect(fixture.adapter.observeTrafficEdge(fixture.hostname, target, binding)).resolves.toMatchObject({ state: 'active', markerVerified: true });
    expect(fixture.fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    await expect(fixture.adapter.prepareTrafficEdge(fixture.hostname, target, binding)).resolves.toEqual(binding);
    await expect(fixture.adapter.ensureTrafficEdge(fixture.hostname, target, binding)).resolves.toMatchObject({ success: true, data: { applied: 0, skipped: 1 } });
    expect(fixture.fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    const restored = await fixture.adapter.ensureMaintenanceEdge(fixture.hostname, fixture.binding.contentHash, binding);
    expect(restored).toMatchObject({ success: true, data: { binding: fixture.binding } });
    expect((restored.data?.binding as Record<string, unknown>).origin).toBeUndefined();
    expect(fixture.fetchMock.mock.calls.some(([, init]) => init?.method === 'POST' || init?.method === 'DELETE')).toBe(false);
  });

  it('blocks a different account and unknown or mismatched public marker', async () => {
    const fixture = setup();
    const target = { origin: 'https://target.run.app', targetFingerprint: 'target' };
    await expect(fixture.adapter.ensureTrafficEdge(fixture.hostname, target, { ...fixture.binding, accountId: 'other' })).resolves.toMatchObject({ success: false });
    expect(fixture.fetchMock).not.toHaveBeenCalled();
    const result = await fixture.adapter.ensureTrafficEdge(fixture.hostname, target, fixture.binding);
    const binding = result.data?.binding as typeof fixture.binding & typeof target;
    fixture.fetchMock.mockImplementation(async input => String(input).startsWith(`https://${fixture.hostname}/`)
      ? new Response(null, { status: 204, headers: { 'X-Hypervibe-Traffic': 'different' } })
      : Response.json({ success: true, result: fixture.routes }));
    await expect(fixture.adapter.observeTrafficEdge(fixture.hostname, target, binding)).resolves.toMatchObject({ state: 'unknown', markerVerified: false });
  });

  it.each(['App.Example.com', 'App.Example.com.'])('normalizes %s consistently for script requests, binding comparison and public observation', async hostname => {
    const fixture = setup();
    const target = { origin: 'https://target.run.app', targetFingerprint: 'target' };
    const existing = { ...fixture.binding, hostname };
    const result = await fixture.adapter.ensureTrafficEdge(hostname, target, existing);
    expect(result.success).toBe(true);
    let handler!: (event: { request: Request; respondWith(value: Promise<Response>): void }) => void;
    const originFetch = vi.fn(async () => new Response('target', { status: 200 }));
    runInNewContext(fixture.source(), { URL, Request, Response, Headers, fetch: originFetch,
      addEventListener: (_kind: string, callback: typeof handler) => { handler = callback; } });
    let response!: Promise<Response>;
    handler({ request: new Request('https://app.example.com/path'), respondWith: value => { response = value; } });
    expect((await response).status).toBe(200);
    expect(originFetch).toHaveBeenCalledOnce();
    handler({ request: new Request(`https://${hostname}/another`), respondWith: value => { response = value; } });
    expect((await response).status).toBe(200);
    expect(originFetch).toHaveBeenCalledTimes(2);
    const binding = result.data?.binding as typeof fixture.binding & typeof target;
    expect(binding.hostname).toBe('app.example.com');
    fixture.fetchMock.mockImplementation(async input => String(input).startsWith('https://app.example.com/')
      ? new Response(null, { status: 204, headers: { 'X-Hypervibe-Traffic': binding.contentHash } })
      : Response.json({ success: true, result: fixture.routes }));
    await expect(fixture.adapter.observeTrafficEdge(hostname, target, binding)).resolves.toMatchObject({ state: 'active', markerVerified: true });
    await expect(fixture.adapter.prepareTrafficEdge('app.example.com', target, existing)).resolves.toMatchObject({ hostname: 'app.example.com', contentHash: binding.contentHash });
    const restored = await fixture.adapter.ensureMaintenanceEdge(hostname, fixture.binding.contentHash, binding);
    expect(restored).toMatchObject({ success: true, data: { binding: fixture.binding } });
    fixture.fetchMock.mockImplementation(async input => String(input).startsWith('https://app.example.com/')
      ? new Response('', { status: 503, headers: { 'X-Hypervibe-Maintenance': fixture.binding.contentHash } })
      : Response.json({ success: true, result: fixture.routes }));
    await expect(fixture.adapter.observeMaintenanceEdge(hostname, fixture.binding)).resolves.toMatchObject({ state: 'active', markerVerified: true });
  });
});
