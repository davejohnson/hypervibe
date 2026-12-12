import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../spec.schema.js';
import { resolveDomainRedirectDns } from '../domain-redirects.js';

const cloudflareDns = {
  provider: 'cloudflare' as const,
  zone: {
    id: 'a'.repeat(32),
    name: 'usebillforge.com',
    accountId: 'b'.repeat(32),
  },
};

function baseSpec(envOverrides: Record<string, unknown> = {}, extraEnvs: Record<string, unknown> = {}) {
  return {
    version: 1,
    project: 'billforge',
    environments: {
      production: {
        hosting: { provider: 'cloudrun', region: 'us-central1' },
        services: { web: { workloadKind: 'web' } },
        domains: [{ domain: 'usebillforge.com', service: 'web', dns: cloudflareDns }],
        ...envOverrides,
      },
      ...extraEnvs,
    },
  };
}

describe('domainRedirects spec schema', () => {
  it('accepts a canonical www-to-apex redirect inheriting Cloudflare DNS from environment domains', () => {
    const parsed = projectSpecSchema.parse(baseSpec({
      domainRedirects: [{ from: 'www.usebillforge.com', to: 'usebillforge.com' }],
    }));
    const redirect = parsed.environments.production.domainRedirects![0]!;
    expect(redirect).toEqual({
      from: 'www.usebillforge.com',
      to: 'usebillforge.com',
      statusCode: 301,
    });
    expect(resolveDomainRedirectDns(parsed.environments.production, redirect)).toEqual(cloudflareDns);
  });

  it('supports 302, 307, 308 status codes and explicit per-redirect Cloudflare DNS', () => {
    const parsed = projectSpecSchema.parse(baseSpec({
      domains: undefined,
      domainRedirects: [
        { from: 'www.usebillforge.com', to: 'usebillforge.com', statusCode: 308, dns: cloudflareDns },
      ],
    }));
    expect(parsed.environments.production.domainRedirects![0]!.statusCode).toBe(308);
  });

  it('rejects self-redirects and invalid HTTP status codes', () => {
    expect(() => projectSpecSchema.parse(baseSpec({
      domainRedirects: [{ from: 'usebillforge.com', to: 'usebillforge.com' }],
    }))).toThrow(/must be different/i);

    expect(() => projectSpecSchema.parse(baseSpec({
      domainRedirects: [{ from: 'www.usebillforge.com', to: 'usebillforge.com', statusCode: 200 }],
    }))).toThrow();
  });

  it('rejects duplicate redirect source hostnames and collisions with serving domains', () => {
    expect(() => projectSpecSchema.parse(baseSpec({
      domainRedirects: [
        { from: 'www.usebillforge.com', to: 'usebillforge.com' },
        { from: 'www.usebillforge.com', to: 'app.usebillforge.com' },
      ],
    }))).toThrow(/Duplicate redirect source/i);

    expect(() => projectSpecSchema.parse(baseSpec({
      domainRedirects: [{ from: 'usebillforge.com', to: 'www.usebillforge.com' }],
    }))).toThrow(/serving hostname/i);
  });

  it('rejects cross-environment redirect hostname collisions', () => {
    expect(() => projectSpecSchema.parse(baseSpec(
      { domainRedirects: [{ from: 'www.usebillforge.com', to: 'usebillforge.com' }] },
      {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: { workloadKind: 'web' } },
          domains: [{ domain: 'staging.usebillforge.com', service: 'web', dns: cloudflareDns }],
          domainRedirects: [{ from: 'www.usebillforge.com', to: 'staging.usebillforge.com' }],
        },
      }
    ))).toThrow(/only one environment/i);
  });

  it('rejects missing, non-Cloudflare, or mismatched DNS zones', () => {
    expect(() => projectSpecSchema.parse(baseSpec({
      domains: undefined,
      domainRedirects: [{ from: 'www.usebillforge.com', to: 'usebillforge.com' }],
    }))).toThrow(/Cloudflare DNS for the zone/i);

    expect(() => projectSpecSchema.parse(baseSpec({
      domainRedirects: [{ from: 'www.otherdomain.com', to: 'usebillforge.com' }],
    }))).toThrow(/Cloudflare DNS for the zone/i);

    expect(() => projectSpecSchema.parse(baseSpec({
      domains: undefined,
      domain: 'usebillforge.com',
      dns: { provider: 'aws', zone: { id: 'Z123456', name: 'usebillforge.com', accountId: '123456789012' } },
      domainRedirects: [{ from: 'www.usebillforge.com', to: 'usebillforge.com' }],
    }))).toThrow(/require Cloudflare DNS/i);
  });
});
