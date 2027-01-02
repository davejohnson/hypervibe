import { describe, expect, it } from 'vitest';
import '../../../application/providers.js';
import { nativeDatabaseConnectivity } from '../../registry/database-connectivity.js';
import { providerRegistry } from '../../registry/provider.registry.js';
import { projectSpecSchema } from '../spec.schema.js';

function spec(hosting: string, database: Record<string, unknown> = {}) {
  return { version: 1, project: 'defaults', environments: { production: { hosting: { provider: hosting }, services: {}, database } } };
}

describe('host-native database default', () => {
  it.each([
    ['cloudrun', 'cloudsql'],
    ['aws', 'rds'],
    ['azure', 'azure-postgres'],
  ])('uses the %s platform database when database.provider is omitted', (hosting, expected) => {
    const parsed = projectSpecSchema.parse(spec(hosting));
    expect(parsed.environments.production.database?.provider).toBe(expected);
  });

  it('never replaces an explicit provider and leaves environments without a database alone', () => {
    const explicit = spec('cloudrun', { provider: 'rds' });
    expect(projectSpecSchema.parse(explicit).environments.production.database?.provider).toBe('rds');
    const noDatabase = { version: 1, project: 'defaults', environments: { production: { hosting: { provider: 'cloudrun' }, services: {} } } };
    expect(projectSpecSchema.parse(noDatabase).environments.production.database).toBeUndefined();
  });

  it('leaves an unknown host for schema validation to report', () => {
    expect(projectSpecSchema.safeParse(spec('unknown-host')).success).toBe(false);
  });

  it('keeps unchanged mixed-provider specs with a legacy Railway database: {} readable alongside cloud environments', () => {
    const mixed = {
      version: 1,
      project: 'mixed-legacy',
      environments: {
        legacy: { hosting: { provider: 'railway' }, services: {}, database: {} },
        production: { hosting: { provider: 'cloudrun' }, services: {}, database: {} },
      },
    };
    const parsed = projectSpecSchema.parse(mixed);
    expect(parsed.environments.legacy.database?.provider).toBe('railway');
    expect(parsed.environments.production.database?.provider).toBe('cloudsql');
  });

  it('accepts database-only app access on a dedicated Cloud SQL database and preserves an omitted policy', () => {
    expect(projectSpecSchema.parse(spec('cloudrun')).environments.production.database).not.toHaveProperty('appAccess');
    expect(projectSpecSchema.parse(spec('cloudrun', { appAccess: 'database-only' })).environments.production.database?.appAccess).toBe('database-only');
    for (const host of ['railway', 'aws', 'azure']) {
      expect(projectSpecSchema.safeParse(spec(host, { placement: 'dedicated', appAccess: 'database-only' })).success).toBe(false);
    }
    for (const db of [{ placement: 'app' }, { provider: 'railway' }]) {
      expect(projectSpecSchema.safeParse(spec('cloudrun', { ...db, appAccess: 'database-only' })).success).toBe(false);
    }
  });

  it('accepts a connection cap only for a database on a shared Cloud SQL server, and only while the environments fit the server', () => {
    const shared = { provider: 'cloudsql', placement: 'app' };
    expect(projectSpecSchema.parse(spec('cloudrun', { ...shared, connections: 12 })).environments.production.database?.connections).toBe(12);
    expect(projectSpecSchema.parse(spec('cloudrun', shared)).environments.production.database).not.toHaveProperty('connections');
    for (const refused of [spec('cloudrun', { connections: 12 }), spec('cloudrun', { placement: 'dedicated', connections: 12 }),
      spec('aws', { placement: 'app', connections: 12 }), spec('azure', { connections: 12 }), spec('cloudrun', { ...shared, connections: 21 }), spec('cloudrun', { ...shared, connections: 0 })]) {
      expect(projectSpecSchema.safeParse(refused).success).toBe(false);
    }
    const two = (staging: Record<string, unknown>, production: Record<string, unknown>) => { const base = spec('cloudrun', production);
      return { ...base, environments: { ...base.environments, staging: { ...base.environments.production, database: { ...shared, ...staging } } } }; };
    expect(projectSpecSchema.safeParse(two({ connections: 10 }, { ...shared, connections: 10 })).success).toBe(true);
    expect(projectSpecSchema.safeParse(two({ connections: 12 }, { ...shared, connections: 5 })).success).toBe(true);
    const over = projectSpecSchema.safeParse(two({ connections: 16 }, shared));
    expect(over.success).toBe(false);
    expect(JSON.stringify(over.error?.issues)).toMatch(/would be allowed 21 connections together; the server has room for 20.*placement \\"dedicated\\"/);
    // An environment with its own server does not count, and unchanged setups with many environments keep working.
    expect(projectSpecSchema.safeParse(two({ connections: 16 }, { provider: 'cloudsql', placement: 'dedicated' })).success).toBe(true);
  });

  it('accepts a named dedicated database host only for an isolated Cloud SQL tenant', () => {
    const test = (child: Record<string, unknown>, owner: Record<string, unknown> = { appAccess: 'database-only' }) =>
      projectSpecSchema.safeParse({
        version: 1, project: 'hosting', environments: {
          production: { hosting: { provider: 'cloudrun' }, services: {}, database: owner },
          staging: { hosting: { provider: 'cloudrun' }, services: {}, database: { hostEnvironment: 'production', ...child } },
        }
      });
    expect(test({}).success).toBe(true);
    for (const child of [{ hostEnvironment: 'missing' }, { hostEnvironment: 'staging' }, { placement: 'dedicated' }, { size: 'micro' }]) {
      expect(test(child).success).toBe(false);
    }
    expect(test({}, {}).success).toBe(false);
    expect(test({}, { placement: 'app' }).success).toBe(false);
  });

  it.each(['cloudrun', 'aws', 'azure'])('accepts opt-in automated backups for the native %s database', (hosting) => {
    const database = (settings: Record<string, unknown>) => projectSpecSchema.parse(spec(hosting, settings)).environments.production.database;
    expect(database({ automatedBackups: true })?.automatedBackups).toBe(true);
    expect(database({})).not.toHaveProperty('automatedBackups');
    expect(projectSpecSchema.safeParse(spec(hosting, { automatedBackups: false })).success).toBe(false);
  });

  it.each([['railway', 'railway'], ['railway', 'cloudsql'], ['cloudrun', 'rds'], ['azure', 'railway']])(
    'refuses automated backup intent outside a managed cloud database (%s / %s)', (hosting, provider) => {
      expect(projectSpecSchema.safeParse(spec(hosting, { provider, automatedBackups: true })).success).toBe(false);
    });

  it('shares the exact connectivity metadata used by registered native database adapters', () => {
    const registeredNativeProviders = providerRegistry.namesFor('database').filter(name =>
      providerRegistry.getMetadata(name)?.lifecycle?.databaseConnectivity
    );
    expect(registeredNativeProviders).toEqual([]);
    for (const provider of registeredNativeProviders) {
      const connectivity = nativeDatabaseConnectivity[provider as keyof typeof nativeDatabaseConnectivity];
      expect(providerRegistry.getMetadata(provider)?.lifecycle?.databaseConnectivity).toEqual(connectivity);
    }
  });
});
