import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import { engineEnvironmentProblems, environmentDomainRedirects, isEngineManaged } from '../infrastructure-engine-selection.js';

function specFor(provider: 'cloudrun' | 'aws' | 'azure' | 'railway', engine?: 'opentofu') {
  return projectSpecSchema.parse({ version: 1, project: 'engine-selection', environments: {
    staging: { hosting: { provider, ...(engine ? { engine } : {}) }, services: { web: {} } },
  }, secrets: { API_KEY: { ownership: 'delegated', principal: 'app-owner', environments: ['staging'] } } });
}

describe('default Cloudflare www redirect', () => {
  const site = { hosting: { provider: 'cloudrun' }, services: { storefront: {} } };
  const dns = { provider: 'cloudflare', zone: { name: 'example.co.uk', accountId: 'customer', id: 'zone' } };
  const root = { domain: dns.zone.name, dns };
  const route = { from: 'www.example.co.uk', to: 'example.co.uk', statusCode: 301 };
  function project(choices: Record<string, unknown>, others = {}) {
    return projectSpecSchema.parse({ version: 1, project: 'shop', environments: { ...others, live: { ...site, ...choices } } });
  }
  it.each(['cloudrun', 'azure', 'aws'])('uses the exact public zone on %s without adding a serving hostname', provider => {
    const spec = project({ hosting: { provider }, domain: 'EXAMPLE.co.uk.', dns });
    const before = structuredClone(spec);
    expect(environmentDomainRedirects(spec, 'live')).toEqual([{ ...route, dns }]);
    expect(spec).toEqual(before);
  });

  it('follows an additional root across environments without keeping a stale redirect', () => {
    const spec = project({ domains: [root] }, { destination: site });
    expect(environmentDomainRedirects(spec, 'live')).toEqual([{ ...route, dns }]);
    spec.environments.destination.domains = spec.environments.live.domains;
    delete spec.environments.live.domains;
    expect(environmentDomainRedirects(spec, 'live')).toEqual([]);
    expect(environmentDomainRedirects(spec, 'destination')).toEqual([{ ...route, dns }]);
  });

  it('reuses only the selected zone and connection for a Google frontend', () => {
    const spec = project({ googleHttpsLoadBalancer: {
      hostname: root.domain, service: 'storefront', dns: { ...dns, connectionScope: 'shop', policy: { proxy: 'off' },
        adoptRecords: [{ id: 'manual', type: 'A', name: root.domain, values: ['192.0.2.3'] }] },
    } });
    expect(environmentDomainRedirects(spec, 'live')).toEqual([{ ...route, dns: { ...dns, connectionScope: 'shop' } }]);
  });

  it('leaves explicit lists, www routes, and other environments’ claims alone', () => {
    const explicit = [{ ...route, to: 'custom.example.org', statusCode: 308 }];
    for (const domainRedirects of [explicit, []]) {
      expect(environmentDomainRedirects(project({ ...root, domainRedirects }), 'live')).toEqual(domainRedirects);
    }
    expect(environmentDomainRedirects(project({ ...root, domains: [{ domain: route.from }] }), 'live')).toEqual([]);
    for (const other of [{ domain: route.from }, { domainRedirects: [{ ...route, dns }] }, root]) {
      expect(environmentDomainRedirects(project(root, { preview: { ...site, ...other } }), 'live')).toEqual([]);
    }
  });

  it('skips subdomains, private suffixes, unselected or private zones, and unsupported hosting', () => {
    for (const choices of [
      { domain: 'docs.example.co.uk', dns }, { domain: 'www.example.co.uk', dns },
      { domain: 'customer.github.io', dns: { ...dns, zone: { ...dns.zone, name: 'customer.github.io' } } },
      { ...root, dns: { ...dns, policy: { exposure: 'private' } } },
      { ...root, dns: { ...dns, policy: { tls: 'disabled' } } },
      { ...root, dns: { provider: 'gcp', zone: { name: root.domain, projectId: 'project', id: 'zone' } } },
      { domain: root.domain }, { ...root, hosting: { provider: 'railway' } },
    ]) expect(environmentDomainRedirects(project(choices), 'live')).toEqual([]);
  });
});

// Contract: the engine is not a setting. Google Cloud, AWS and Azure always use
// OpenTofu; Railway never does (ARCHITECTURE.md, Provider Scope).
describe('engine selection', () => {
  it.each(['cloudrun', 'aws', 'azure'] as const)('always manages %s with the engine, with or without an older engine flag', (provider) => {
    for (const spec of [specFor(provider), specFor(provider, 'opentofu')]) {
      const environment = spec.environments.staging;
      expect(isEngineManaged(environment)).toBe(true);
      expect(environment.hosting).not.toHaveProperty('engine');
      expect(engineEnvironmentProblems(spec, 'staging')).toEqual([]);
    }
  });

  it('never manages Railway with the engine, and ignores an engine flag there too', () => {
    for (const spec of [specFor('railway'), specFor('railway', 'opentofu')]) {
      expect(isEngineManaged(spec.environments.staging)).toBe(false);
      expect(spec.environments.staging.hosting).toEqual({ provider: 'railway' });
    }
  });

  it.each(['cloudrun', 'aws', 'azure'] as const)('refuses capabilities no engine builds yet on %s', (provider) => {
    const spec = specFor(provider, 'opentofu');
    const environment = spec.environments.staging;
    environment.backups = { mode: 'daily' } as never;
    environment.email = { enabled: true } as never;
    environment.domainRegistration = { provider: 'cloudflare', register: true };
    environment.services.web!.volume = { mountPath: '/data' } as never;
    environment.database = { engine: 'postgres', provider: provider === 'cloudrun' ? 'cloudsql' : provider === 'aws' ? 'rds' : 'azure-postgres', resilience: { backups: { retainedBackups: 14, pitrRetentionDays: 7 } } } as never;
    const problems = engineEnvironmentProblems(spec, 'staging').join('\n');
    for (const field of ['backups', 'email', 'domainRegistration', 'filesystem volumes', 'database.resilience']) expect(problems).toContain(field);
  });

  it('keeps domainTarget available on AWS and Azure, where the engine recommends it', () => {
    for (const provider of ['aws', 'azure'] as const) {
      const spec = specFor(provider, 'opentofu');
      spec.environments.staging.domainTarget = { environment: 'production' } as never;
      expect(engineEnvironmentProblems(spec, 'staging')).toEqual([]);
    }
  });

  it('accepts outside keys without losing GCP capability guards', () => {
    const spec = specFor('cloudrun');
    expect(engineEnvironmentProblems(spec, 'staging')).toEqual([]);
    spec.environments.staging.database = { engine: 'mysql', provider: 'cloudsql' } as never;
    expect(engineEnvironmentProblems(spec, 'staging')).toContain('The OpenTofu engine manages Cloud SQL only with engine "postgres".');
  });

  it('reserves cache, queue and S3-specific names only for desired Cloud Run resources that supply them', () => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'gcp-alias', environments: {
      staging: { hosting: { provider: 'cloudrun' }, database: { provider: 'cloudsql' },
        storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'US', injectInto: ['web'] } },
        services: { web: { databaseEnvAliases: { REDIS_URL: 'DATABASE_URL', QUEUE_BACKEND: 'DATABASE_URL', AWS_ACCESS_KEY_ID: 'DATABASE_URL' } } } },
    } });
    expect(engineEnvironmentProblems(spec, 'staging')).toEqual([]);
  });

  it.each(['cloudrun', 'aws', 'azure'] as const)('allows Cloudflare Email Routing forwarding on %s while still refusing SendGrid email', (provider) => {
    const spec = specFor(provider);
    spec.environments.staging.domain = 'app.example.com';
    spec.environments.staging.email = {
      enabled: true,
      forwarding: { aliases: { support: 'owner@example.net' }, catchAll: { action: 'drop' } },
    };
    expect(engineEnvironmentProblems(spec, 'staging')).toEqual([]);

    spec.environments.staging.email = {
      enabled: true,
      sender: { address: 'hello@app.example.com' },
      forwarding: { aliases: { support: 'owner@example.net' }, catchAll: { action: 'drop' } },
    };
    expect(engineEnvironmentProblems(spec, 'staging').join('\n')).toContain('email');
  });
});
