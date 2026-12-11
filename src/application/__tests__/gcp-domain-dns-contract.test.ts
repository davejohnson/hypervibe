import { afterEach, describe, expect, it, vi } from 'vitest';
import { planDomain, observeDomainMapping, executeDomainAction, DOMAIN_VERIFY_OPERATION, DOMAIN_READY_OPERATION, type DomainContext } from '../infrastructure-engine-domain.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const context: DomainContext = { gcpProjectId: 'dns-contract-project', region: 'us-central1', serviceName: 'web-production',
  adapter: { siteVerificationAccessToken: async () => 'synthetic-site', engineAccessToken: async () => 'synthetic-engine',
    engineDeploymentIdentity: () => 'deploy@dns-contract-project.iam.gserviceaccount.com' } as never };
const owned = { items: [{ id: 'dns://example.com', site: { type: 'INET_DOMAIN', identifier: 'example.com' },
  owners: ['deploy@dns-contract-project.iam.gserviceaccount.com'] }] };
const mapping = { metadata: { name: 'app.example.com', namespace: '123456789', uid: 'mapping-uid', generation: 1 },
  spec: { routeName: 'web-production' }, status: { observedGeneration: 1,
    conditions: [{ type: 'Ready', status: 'True' }, { type: 'CertificateProvisioned', status: 'True' }],
    resourceRecords: [{ name: 'app', type: 'CNAME', rrdata: 'provider-observed.example.net.' }] } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

describe('Cloud Run domain source contract', () => {
  it('rechecks the permanent www redirect against the selected root at apply', async () => {
    const www = 'www.example.com';
    const selected = { ...context, redirectTo: 'example.com' };
    let destination = 'example.com';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/webResource')) return json(owned);
      if (url.pathname.includes('/domainmappings/')) return json({ ...mapping, metadata: { ...mapping.metadata, name: www },
        status: { ...mapping.status, resourceRecords: [{ name: 'www', type: 'CNAME', rrdata: 'provider-observed.example.net.' }] } });
      if (url.hostname !== www) throw new Error('Unexpected redirect target');
      return new Response(null, { status: 308, headers: { location: `https://${destination}${url.pathname}${url.search}` } });
    }));
    const plan = await planDomain(selected, www, '/health', 'example.com');
    expect(plan.serving).toBe(true);
    const action = plan.after[0];
    if (!action) throw new Error('Missing HTTPS readiness action');
    destination = 'other.example.com';
    expect(await executeDomainAction(selected, action)).toMatchObject({ success: false, status: 'pending' });
    destination = 'example.com';
    expect(await executeDomainAction(selected, action)).toMatchObject({ success: true });
    expect((await planDomain(context, www, '/health', 'example.com')).serving).toBe(false);
  });

  it('recognises an observed certificate delay while rejecting stale, failed or unrelated conditions', async () => {
    const wait = { type: 'Ready', status: 'Unknown', reason: 'CertificatePending' };
    const observation = async (conditions: Array<{ type: string; status: string; reason?: string }>, observedGeneration = 1) => {
      vi.stubGlobal('fetch', vi.fn(async () => json({ ...mapping, status: { ...mapping.status, conditions, observedGeneration } })));
      return observeDomainMapping(context, mapping.metadata.name);
    };
    expect(await observation([wait])).toMatchObject({ state: 'present', ready: false, waitingForCertificate: true });
    const pendingCertificate = { type: 'CertificateProvisioned', status: 'Unknown', reason: 'CertificatePending' };
    for (const result of [await observation([{ ...wait, reason: 'RouteMissing' }, pendingCertificate]),
      await observation([wait, { ...pendingCertificate, reason: 'CertificateFailed' }]),
      await observation([wait, { ...pendingCertificate, status: 'True' }]), await observation([wait], 0), await observation([{ ...wait, reason: 'RouteMissing' }]),
      await observation([wait, { type: 'DomainRoutable', status: 'False' }]), await observation([])]) {
      expect(result).not.toHaveProperty('waitingForCertificate');
    }
  });
  it.each(['ghs.googlehosted.com', 'other.example.net'])('preserves the explicitly adopted Google subdomain alias only when public DNS and HTTPS verify (%s)', async publicTarget => {
    const host = 'app.example.com';
    const dns = { provider: 'cloudflare' as const, zone: { id: 'zone', accountId: 'account', name: 'example.com' },
      adoptRecords: [{ id: 'currently-adopted', name: host, type: 'CNAME' as const, values: ['ghs.googlehosted.com'] }] };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/webResource')) return json(owned);
      if (url.pathname.includes('/domainmappings/')) return json({ ...mapping, status: { ...mapping.status,
        resourceRecords: [{ type: 'A', rrdata: '216.239.32.21' }, { type: 'AAAA', rrdata: '2001:4860:4802:32::15' }] } });
      if (url.hostname === host) return new Response('healthy');
      if (url.hostname === 'dns.google') return json({ Status: 0, TC: false, AD: false, CD: false, Question: [{ name: host, type: 5 }],
        Answer: [{ name: host + '.', type: 5, data: publicTarget + '.' }] });
      throw new Error('Unexpected endpoint');
    }));
    const plan = await planDomain(context, host, '/', 'example.com', dns);
    if (publicTarget !== 'ghs.googlehosted.com') {
      expect(plan.blocked).toMatch(/alias/i);
      expect(plan.dnsRecords).toBeUndefined();
      return;
    }
    expect(plan).toMatchObject({ serving: true, retainedAlias: { id: 'currently-adopted', target: publicTarget },
      dnsRecords: [{ key: 'gcp_domain_cname', name: host, type: 'CNAME', values: [publicTarget], proxied: false }] });
    expect(plan.mapping?.dnsRecords?.map(r => r.type)).toEqual(['A', 'AAAA']);
  });

  it('plans base-domain ownership TXT before any mapping traffic requirements', async () => {
    const requests: Array<{ url: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input); requests.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      // Google answers {} with no items field when the identity has verified nothing yet.
      if (url.endsWith('/webResource')) return json({});
      if (url.endsWith('/token')) return json({ token: 'google-site-verification=fixture-proof', method: 'DNS_TXT' });
      if (url.includes('/domainmappings/')) return json({}, 404);
      throw Error('Unexpected request');
    }));
    const result = await planDomain(context, 'app.example.com', '/', 'example.com');
    expect(result).toMatchObject({ ownershipPresent: false, mappingPresent: false, verificationDomain: 'example.com',
      dnsRecords: [{ name: 'example.com', type: 'TXT', values: ['google-site-verification=fixture-proof'] }] });
    expect(requests.find(request => request.url.endsWith('/token'))?.body).toEqual({ site: { type: 'INET_DOMAIN', identifier: 'example.com' }, verificationMethod: 'DNS_TXT' });
    expect(result.before).toHaveLength(1);
    expect(result.before[0]?.metadata).toMatchObject({ operation: DOMAIN_VERIFY_OPERATION, verificationDomain: 'example.com' });
  });

  it('treats Site Verification permission failures as unknown ownership', async () => {
    const fetch = vi.fn(async () => json({ error: { message: 'Permission denied' } }, 403));
    vi.stubGlobal('fetch', fetch);
    const result = await planDomain(context, 'app.example.com', '/', 'example.com');
    expect(result.blocked).toContain('403');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('uses complete provider-observed mapping records rather than a hardcoded Google target', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/webResource') ? json(owned) : json(mapping)));
    const result = await planDomain(context, 'app.example.com', '/', 'example.com');
    expect(result).toMatchObject({ ownershipPresent: true, mappingPresent: true,
      dnsRecords: [{ name: 'app.example.com', type: 'CNAME', values: ['provider-observed.example.net'] }] });
    expect(result.sourceFingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it('blocks a mapping attached to a different native service', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/webResource') ? json(owned) : json({ ...mapping, spec: { routeName: 'other-service' } })));
    expect((await planDomain(context, 'app.example.com', '/', 'example.com')).blocked).toContain('service');
  });

  it('does not certify a replacement mapping that appeared after the readiness plan', async () => {
    let returned = mapping;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/webResource')
      ? json(owned) : String(input).startsWith('https://app.example.com') ? new Response('ok') : json(returned)));
    const planned = await planDomain(context, 'app.example.com', '/', 'example.com');
    returned = { ...mapping, metadata: { ...mapping.metadata, uid: 'replacement-uid' } };
    const action = planned.after[0]!;
    expect(await executeDomainAction(context, action)).toMatchObject({ status: 'blocked' });
  });

  it('returns a readiness noop only after the mapped hostname returns successful HTTPS', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/webResource')
      ? json(owned) : String(input).startsWith('https://app.example.com') ? new Response('ready', { status: 200 }) : json(mapping)));
    const result = await planDomain(context, 'app.example.com', '/', 'example.com');
    expect(result.after[0]).toMatchObject({ type: 'noop', metadata: { operation: DOMAIN_READY_OPERATION } });
  });

  it('does not silently move base-domain proof into a delegated child zone', async () => {
    const fetch = vi.fn(async () => json({ items: [] })); vi.stubGlobal('fetch', fetch);
    expect((await planDomain(context, 'app.example.com', '/', 'app.example.com')).blocked).toContain('example.com');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('plans traffic in a delegated zone when the base domain is already verified', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/webResource')) return json(owned);
      if (String(input).includes('/domainmappings/')) return json(mapping);
      if (String(input) === 'https://app.example.com/') return new Response('healthy');
      throw new Error('Unexpected request');
    }));
    const plan = await planDomain(context, 'app.example.com', '/', 'app.example.com');
    expect(plan).toMatchObject({ ownershipPresent: true, serving: true, dnsRecords: [
      { name: 'app.example.com', type: 'CNAME', values: ['provider-observed.example.net'] },
    ] });
  });

  it('verifies only the already staged base-domain TXT without requesting a new token', async () => {
    const calls: string[] = [];
    let verified = false;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input); calls.push(url);
      if (url.endsWith('/webResource')) return json(verified ? owned : { items: [] });
      if (url.includes('webResource?')) {
        expect(JSON.parse(String(init?.body))).toEqual({ site: { type: 'INET_DOMAIN', identifier: 'example.com' } });
        verified = true; return json(owned.items[0]);
      }
      throw Error('Unexpected write');
    }));
    const result = await executeDomainAction(context, { id: 'domain-verify:app.example.com', type: 'create',
      resource: { kind: 'domain', name: 'app.example.com ownership', provider: 'gcp' }, verified: true, reason: 'Verify staged proof',
      metadata: { operation: DOMAIN_VERIFY_OPERATION, domain: 'app.example.com', verificationDomain: 'example.com' } });
    expect(result.success).toBe(true);
    expect(calls.some(url => url.endsWith('/token'))).toBe(false);
  });

  it.each([301, 401, 404, 500])('does not report readiness for HTTPS status %s', async status => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).startsWith('https://app.example.com') ? new Response('', { status }) : json(mapping)));
    const result = await executeDomainAction(context, { id: 'domain-ready:app.example.com', type: 'update',
      resource: { kind: 'domain', name: 'app.example.com certificate', provider: 'gcp' }, verified: true, reason: 'Check readiness',
      metadata: { operation: DOMAIN_READY_OPERATION, domain: 'app.example.com', healthPath: '/' } });
    expect(result).toMatchObject({ success: false, status: 'pending' });
  });
});
