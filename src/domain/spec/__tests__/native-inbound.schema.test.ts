import { expect, it } from 'vitest';
import { projectSpecSchema } from '../spec.schema.js';

const zone = { provider: 'cloudflare', zone: { name: 'example.com', id: 'zone1', accountId: 'account1' } };
const source = { hosting: { provider: 'railway' }, domain: 'staging.example.com', dns: zone, email: { enabled: true,
  inbound: { hostname: 'old.staging.example.com', service: 'web' } }, services: { web: { public: true } } };
const route = { hostname: 'new.staging.example.com', service: 'web', path: '/mail/inbound', fromEnvironment: 'staging' };
function spec(hostname = route.hostname, provider = 'cloudrun', publiclyReachable = true) {
  return { version: 1, project: 'mail', environments: { staging: source, next: {
    production: false, hosting: { provider }, services: { web: { public: publiclyReachable } },
    inboundTestEmail: { ...route, hostname },
  } } };
}
it('declares a separate Google test inbox using a recorded domain owner without claiming its domain', () => {
  const result = projectSpecSchema.parse(spec());
  expect(result.environments.next).toMatchObject({ inboundTestEmail: route, email: { enabled: false } });
  expect(result.environments.staging!.email.inbound?.hostname).toBe('old.staging.example.com');
});
it.each([['old.staging.example.com', 'cloudrun', true], ['other.example.com', 'cloudrun', true],
  [route.hostname, 'aws', true], [route.hostname, 'cloudrun', false]] as const)('rejects conflicting or unsupported ownership', (host, provider, web) => {
  expect(projectSpecSchema.safeParse(spec(host, provider, web)).success).toBe(false);
});
