import { describe, expect, it } from 'vitest';
import { environmentDomains, routeEnvironment } from '../../services/infrastructure-engine-selection.js';
import { environmentSpecSchema, projectSpecSchema } from '../spec.schema.js';

const environment = { hosting: { provider: 'aws-ecs' }, domain: 'app.example.com' };
const cloudflare = { provider: 'cloudflare', zone: { id: 'cf-zone-123', name: 'example.com', accountId: 'cf-account-123' } };

describe('DNS desired state at the environment boundary', () => {
  it('routes www to the root service in the same zone without inheriting permission to import records', () => {
    const site = environmentSpecSchema.parse({
      hosting: { provider: 'cloudrun' }, services: { store: {}, api: {} },
      domains: [
        { domain: 'example.com', service: 'store', dns: { ...cloudflare, connectionScope: 'dns-site',
          adoptRecords: [{ name: 'example.com', id: 'root', type: 'A', values: ['192.0.2.5'] }] } },
        { domain: 'www.example.com', redirectToApex: true },
      ],
    });
    expect(environmentDomains(site)[1]).toEqual({
      domain: 'www.example.com', service: 'store', redirectTo: 'example.com', dns: { ...cloudflare, connectionScope: 'dns-site' },
    });
    expect(routeEnvironment(site, 'www.example.com').domainService).toBe('store');
  });

  it('refuses redirects to unrelated, absent or cross-environment sites', () => {
    const site = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
    const redirect = { domain: 'www.example.com', redirectToApex: true };
    for (const [live, preview] of [
      [{ domains: [redirect] }, {}], [{ domain: 'example.net', domains: [redirect] }, {}],
      [{ domain: 'example.com', domains: [{ ...redirect, service: 'web' }] }, {}],
      [{ domain: 'example.com', domains: [{ ...redirect, domain: 'api.example.com' }] }, {}],
      [{ domain: 'example.com', domains: [redirect] }, { domain: 'www.example.com' }],
    ]) {
      expect(projectSpecSchema.safeParse({ version: 1, project: 'pairs', environments: {
        live: { ...site, ...live }, preview: { ...site, ...preview },
      } }).success).toBe(false);
    }
  });

  it.each([
    cloudflare,
    { provider: 'gcp', zone: { id: '123456', name: 'example.com', projectId: 'dns-project' } },
    { provider: 'aws', zone: { id: 'Z0123456789', name: 'example.com', accountId: '123456789012' } },
    { provider: 'azure', zone: { id: '/subscriptions/sub/resourceGroups/dns/providers/Microsoft.Network/dnsZones/example.com', name: 'example.com', subscriptionId: 'sub', resourceGroup: 'dns' } },
  ])('keeps DNS provider independent from hosting: $provider', (dns) => {
    const parsed = environmentSpecSchema.parse({ ...environment, dns });
    expect(parsed).toMatchObject({ hosting: environment.hosting, dns });
  });

  it('accepts several Google domains with separate zone and connection selections', () => {
    const extra = { domain: 'CLIENT.OTHER.ORG.', dns: { ...cloudflare, connectionScope: 'dns/other', zone: { ...cloudflare.zone, name: 'other.org', id: 'cf-zone-456' } } };
    const target = { ...environment, hosting: { provider: 'cloudrun' }, dns: cloudflare, domains: [extra] };
    expect(environmentSpecSchema.parse(target).domains?.[0]).toEqual({ ...extra, domain: 'client.other.org' });
    expect(environmentSpecSchema.safeParse({ ...target, domains: [{ ...extra, dns: cloudflare }] }).success).toBe(false);
    expect(environmentSpecSchema.safeParse({ ...target, domains: [{ domain: 'app.example.com', dns: cloudflare }] }).success).toBe(false);
    expect(environmentSpecSchema.safeParse({ ...target, hosting: { provider: 'railway' } }).success).toBe(false);
  });

  it.each(['cloudrun', 'aws', 'azure'])('routes apex and www to the website and api to its own service on %s', provider => {
    const spec = { hosting: { provider }, services: { website: { workloadKind: 'web' }, backend: { workloadKind: 'web' } },
      domain: 'example.com', domainService: 'website', dns: cloudflare,
      domains: [{ domain: 'www.example.com' }, { domain: 'api.example.com', service: 'backend' }] };
    expect(environmentSpecSchema.parse(spec)).toMatchObject({ domainService: 'website', domains: spec.domains });
    for (const service of ['missing', 'internal', 'jobs']) {
      const invalid = { ...spec, services: { ...spec.services, internal: { workloadKind: 'web', public: false }, jobs: { workloadKind: 'worker' } },
        domains: [{ domain: 'api.example.com', service }] };
      expect(environmentSpecSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('uses the configured service regardless of the hostname label or its position', () => {
    const site = environmentSpecSchema.parse({ hosting: { provider: 'azure' },
      services: { catalog: {}, invoices: {} }, domain: 'portal.acme.org', domainService: 'catalog',
      domains: [{ domain: 'api.acme.org' }, { domain: 'billing.other.org', service: 'invoices' }] });
    expect(environmentDomains(site).map(route => [route.domain, route.service])).toEqual([
      ['portal.acme.org', 'catalog'], ['api.acme.org', 'catalog'], ['billing.other.org', 'invoices'],
    ]);
    expect(routeEnvironment(site, 'billing.other.org').domainService).toBe('invoices');
  });

  it('keeps old custom-domain specs without adding DNS ownership', () => {
    const parsed = environmentSpecSchema.parse({ ...environment, domainProxy: true });
    expect(parsed).not.toHaveProperty('dns');
    expect(parsed.domainProxy).toBe(true);
  });

  it.each([
    { ...cloudflare, zone: { id: 'cf-zone-123', name: 'example.com' } },
    { ...cloudflare, zone: { ...cloudflare.zone, projectId: 'different-scope' } },
    { provider: 'gcp', zone: { id: '123456', name: 'example.com' } },
    { provider: 'aws', zone: { id: 'Z0123456789', name: 'example.com', accountId: 'not-an-account' } },
    { provider: 'azure', zone: { id: 'zone', name: 'example.com', subscriptionId: 'sub' } },
    { ...cloudflare, zone: { ...cloudflare.zone, name: 'evil-example.com' } },
  ])('rejects incomplete, mixed or unrelated zone identity', (dns) => {
    expect(environmentSpecSchema.safeParse({ ...environment, dns }).success).toBe(false);
  });

  it('allows a DNS fragment alone but requires a domain at project level', () => {
    const selected = { hosting: { provider: 'cloudrun' }, dns: cloudflare };
    expect(environmentSpecSchema.safeParse(selected).success).toBe(true);
    expect(projectSpecSchema.safeParse({ version: 1, project: 'dns-only', environments: { repository: selected } }).success).toBe(false);
  });

  it('rejects contradictory legacy and explicit proxy intent', () => {
    expect(environmentSpecSchema.safeParse({ ...environment, domainProxy: true,
      dns: { ...cloudflare, policy: { proxy: 'off' } } }).success).toBe(false);
  });

  it('retains unsupported security intent so planning can explain the missing capability', () => {
    const dns = { ...cloudflare, connectionScope: 'production-dns', policy: {
      exposure: 'private', dnssec: 'required', tls: 'required', caa: { issuers: ['letsencrypt.org'] },
      wildcard: 'allow', proxy: 'off',
    } };
    expect(environmentSpecSchema.parse({ ...environment, dns })).toMatchObject({ dns });
  });

  it('requires an explicit wildcard policy for a wildcard hostname', () => {
    expect(environmentSpecSchema.safeParse({ ...environment, domain: '*.example.com', dns: cloudflare }).success).toBe(false);
    expect(environmentSpecSchema.safeParse({ ...environment, domain: '*.example.com',
      dns: { ...cloudflare, policy: { wildcard: 'allow' } } }).success).toBe(true);
  });

  it('retains exact reviewed adoption identity and current values', () => {
    const adoptRecords = [{ id: 'cf-record-123', name: 'app.example.com', type: 'CNAME', values: ['old.example.net'] }];
    expect(environmentSpecSchema.parse({ ...environment, dns: { ...cloudflare, adoptRecords } }))
      .toMatchObject({ dns: { adoptRecords } });
    expect(environmentSpecSchema.safeParse({ ...environment, dns: { ...cloudflare,
      adoptRecords: [{ ...adoptRecords[0], name: 'app.other.com' }] } }).success).toBe(false);
    expect(environmentSpecSchema.safeParse({ ...environment, dns: { ...cloudflare,
      adoptRecords: [{ ...adoptRecords[0], values: [] }] } }).success).toBe(false);
  });
});
