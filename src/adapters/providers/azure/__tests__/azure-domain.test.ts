import { describe, expect, it, vi } from 'vitest';
import { azureDomainDnsReady, azureDomainRouteRetired, readAzureDomain } from '../azure-domain.client.js';
import { azureCertificateId, azureDomainConfiguration, type AzureDomainScope } from '../tofu/azure-domain.config.js';
import { azureDomainStage } from '../../../../application/azure-domain.js';
import type { AzureTokenProvider } from '../azure-ops.client.js';
import { PublicDnsClient } from '../../../dns/public-dns.client.js';

const group = '/subscriptions/11111111-0000-0000-0000-000000000000/resourceGroups/hv-demo/providers/Microsoft.App/';
const scope: AzureDomainScope = { appId: group + 'containerApps/hv-demo-web', service: 'web', appCreatedAt: '2026-11-20T10:09:08Z', environmentId: group + 'managedEnvironments/hv-demo-apps',
  owner: 'env-1', domain: 'app.example.com', validation: 'CNAME' };
function fixture(s: AzureDomainScope, modify?: (bodies: any[]) => void) {
  const systemData = { createdAt: s.appCreatedAt };
  const tags = { 'managed-by': 'hypervibe', 'hv-environment': s.owner };
  const bodies = [
    { id: s.appId, systemData, tags, properties: { environmentId: s.environmentId, provisioningState: 'Succeeded', customDomainVerificationId: 'A12FF',
      configuration: { ingress: { external: true, fqdn: 'hv-demo-web.region.azurecontainerapps.io' } } } },
    { id: s.environmentId, systemData, tags: { 'managed-by': 'hypervibe', 'hv-shared': 'testing' }, properties: { provisioningState: 'Succeeded', staticIp: '20.1.2.3', defaultDomain: 'region.azurecontainerapps.io' } },
    { id: azureCertificateId(s), systemData, tags, properties: { domainControlValidation: s.validation, provisioningState: 'Succeeded', subjectName: s.domain } },
  ];
  modify?.(bodies);
  const get = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(init?.method).toBe('GET');
    const index = [s.appId, s.environmentId, azureCertificateId(s)].indexOf(new URL(String(url)).pathname);
    expect(index).toBeGreaterThanOrEqual(0);
    return bodies[index] ? Response.json(bodies[index]) : new Response(null, { status: 404 });
  });
  return { get: async () => 'fixture', fetchImpl: get } satisfies AzureTokenProvider;
}
describe('Azure Container Apps managed domains', () => {
  it.each([{ domain: 'app.example.com', validation: 'CNAME' as const, value: 'hv-demo-web.region.azurecontainerapps.io', type: 'CNAME' },
    { domain: 'example.com', validation: 'HTTP' as const, value: '20.1.2.3', type: 'A' }])('reads the native route and ASUID proof for $domain', async test => {
    const s = { ...scope, domain: test.domain, validation: test.validation };
    const read = await readAzureDomain(fixture(s, bodies => { bodies.pop(); }), s, 'testing');
    expect(read).toMatchObject({ records: [{ name: 'asuid.' + s.domain, type: 'TXT', values: ['A12FF'], purpose: 'verification' },
      { name: s.domain, type: test.type, values: [test.value], purpose: 'traffic' }], certificate: 'absent', serving: false });
    if ('blocked' in read) throw Error(read.blocked);
    const dns = new PublicDnsClient();
    vi.spyOn(dns, 'query').mockImplementation(async (name, type) => ({ status: 'known', authenticated: true, code: 0,
      answers: type === 28 ? [] : [{ name, type, data: type === 16 ? '"A12FF"' : test.value }] }));
    expect(await azureDomainDnsReady(read.records, dns)).toBe(true);
    vi.mocked(dns.query).mockResolvedValueOnce({ status: 'unknown' });
    expect(await azureDomainDnsReady(read.records, dns)).toBe(false);
  });

  it('keeps a second reviewed hostname and its certificate in the full Azure ingress PATCH', async () => {
    const sibling = { ...scope, domain: 'example.com', validation: 'HTTP' as const };
    const attachment = { name: sibling.domain.toUpperCase(), bindingType: 'SniEnabled', certificateId: azureCertificateId(sibling) };
    const observe = (binding: object) => readAzureDomain(fixture(scope, bodies => {
      bodies[0].properties.configuration.ingress.customDomains = [binding, { name: scope.domain, bindingType: 'Disabled' }];
    }), scope, 'testing', [sibling]);
    const read = await observe(attachment);
    expect(read).toMatchObject({ attached: true, serving: false, siblings: [attachment] });
    if ('blocked' in read) throw Error(read.blocked);
    const config = azureDomainConfiguration(scope, { tenantId: 'tenant', subscriptionId: 'sub' },
      { hostname: true, certificate: true, bind: true }, read.siblings);
    expect(config.files['domain.tf.json']).toMatchObject({ resource: { azapi_resource_action: { bind: {
      body: { properties: { configuration: { ingress: { customDomains: [attachment,
        { name: scope.domain, bindingType: 'SniEnabled', certificateId: '${azurerm_container_app_environment_managed_certificate.tls.id}' }] } } } },
      lifecycle: [{ ignore_changes: ['body'] }],
    } } } });
    const changed = await observe({ name: sibling.domain, bindingType: 'Disabled' });
    expect(changed).not.toHaveProperty('fingerprint', read.fingerprint);
    expect(await observe({ ...attachment, certificateId: scope.environmentId + '/certificates/foreign' })).toHaveProperty('blocked');
  });

  it('shares app and environment reads within one plan and reads them again for a fresh review', async () => {
    const second = { ...scope, domain: 'www.example.com' };
    const appOnly = fixture(scope, bodies => { bodies.pop(); });
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/managedCertificates/')) return new Response(null, { status: 404 });
      return appOnly.fetchImpl(url, init);
    });
    const tokens = { ...appOnly, fetchImpl };
    const cache = new Map();
    const first = await readAzureDomain(tokens, scope, 'testing', [], cache);
    const other = await readAzureDomain(tokens, second, 'testing', [], cache);
    expect(first).toMatchObject({ attached: false, records: [{ name: 'asuid.' + scope.domain }, { name: scope.domain }] });
    expect(other).toMatchObject({ attached: false, records: [{ name: 'asuid.' + second.domain }, { name: second.domain }] });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    await readAzureDomain(tokens, second, 'testing');
    expect(fetchImpl).toHaveBeenCalledTimes(7);
  });

  it('requires a matching issued certificate and an enabled binding to serve', async () => {
    const request = (bindingType: string, status: string) => readAzureDomain(fixture(scope, bodies => {
      bodies[0].properties.configuration.ingress.customDomains = [{ name: scope.domain, bindingType, ...(bindingType === 'SniEnabled' && { certificateId: azureCertificateId(scope) }) }];
      bodies[2].properties.provisioningState = status;
    }), scope, 'testing');
    expect(await request('Disabled', 'Succeeded')).toMatchObject({ serving: false, certificate: 'issued' });
    expect(await request('SniEnabled', 'Pending')).toMatchObject({ serving: false });
    expect(await request('Disabled', 'Failed')).toMatchObject({ serving: false, certificate: 'failed' });
    expect(await request('SniEnabled', 'Succeeded')).toMatchObject({ serving: true });
  });

  it.each([
    ['foreign hostname', (b: any[]) => { b[0].properties.configuration.ingress.customDomains = [{ name: 'another.example.com', bindingType: 'Disabled' }]; }],
    ['foreign certificate', (b: any[]) => { b[2].tags['hv-environment'] = 'another'; }],
    ['recreated app', (b: any[]) => { b[0].systemData = { createdAt: '2026-11-21T10:09:08Z' }; }],
    ['another ingress', (b: any[]) => { b[0].properties.configuration.ingress.fqdn = 'elsewhere.example.com'; }],
  ] as const)('preserves %s', async (_label, modify) => {
    expect(await readAzureDomain(fixture(scope, modify), scope, 'testing')).toHaveProperty('blocked');
  });

  it('preserves the old Azure origin during propagation and releases a hostname that has moved elsewhere', async () => {
    const native = { ingressHostname: 'test.azurecontainerapps.io', environmentIp: '20.1.2.3' };
    const dns = new PublicDnsClient();
    const query = vi.spyOn(dns, 'query');
    const known = (type: number, data: string) => ({ status: 'known' as const, code: 0, authenticated: false, answers: [{ name: scope.domain, type, data }] });
    query.mockResolvedValue(known(5, native.ingressHostname + '.'));
    expect(await azureDomainRouteRetired(scope.domain, native, dns)).toBe(false);
    query.mockResolvedValue(known(1, native.environmentIp));
    expect(await azureDomainRouteRetired(scope.domain, native, dns)).toBe(false);
    query.mockResolvedValue({ status: 'unknown' });
    expect(await azureDomainRouteRetired(scope.domain, native, dns)).toBe(false);
    query.mockResolvedValue(known(5, 'new.example.org.'));
    expect(await azureDomainRouteRetired(scope.domain, native, dns)).toBe(true);
  });

  it('stages the Azure validation sequence and drops a certificate only after observed hostname removal', async () => {
    const fresh = await readAzureDomain(fixture(scope, b => { b.pop(); }), scope, 'testing');
    if ('blocked' in fresh) throw Error(fresh.blocked);
    const empty = { hostname: false, bind: false, certificate: false };
    expect(azureDomainStage(empty, fresh, false, false)).toEqual(empty);
    expect(azureDomainStage(empty, fresh, false, true)).toEqual({ ...empty, hostname: true });
    const attached = { ...fresh, attached: true };
    expect(azureDomainStage({ ...empty, hostname: true }, attached, false, true)).toEqual({ hostname: true, certificate: true, bind: false });
    const issued = { ...attached, certificate: 'issued' as const };
    const all = { hostname: true, certificate: true, bind: true };
    expect(azureDomainStage({ ...all, bind: false }, issued, false, true)).toEqual(all);
    expect(azureDomainStage(all, issued, true, false)).toEqual({ ...empty, certificate: true });
    expect(azureDomainStage({ ...empty, certificate: true }, { ...issued, attached: false }, true, false)).toEqual(empty);
    const files = azureDomainConfiguration(scope, { tenantId: 'tenant', subscriptionId: 'sub' }, all).files;
    expect(files['domain.tf.json']).toMatchObject({ resource: { azapi_resource_action: { bind: { resource_id: scope.appId, method: 'PATCH',
      body: { properties: { configuration: { ingress: { customDomains: [{ name: scope.domain, bindingType: 'SniEnabled', certificateId: '${azurerm_container_app_environment_managed_certificate.tls.id}' }] } } } } } } } });
  });
});
