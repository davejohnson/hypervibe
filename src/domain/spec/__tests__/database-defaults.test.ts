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
    ['railway', 'railway'],
    ['cloudrun', 'cloudsql'],
    ['aws', 'rds'],
    ['azure', 'azure-postgres'],
  ])('uses the %s platform database when database.provider is omitted', (hosting, expected) => {
    const parsed = projectSpecSchema.parse(spec(hosting));
    expect(parsed.environments.production.database?.provider).toBe(expected);
  });

  it('never replaces an explicit provider and leaves environments without a database alone', () => {
    const explicit = spec('cloudrun', { provider: 'railway' });
    expect(projectSpecSchema.parse(explicit).environments.production.database?.provider).toBe('railway');
    const noDatabase = { version: 1, project: 'defaults', environments: { production: { hosting: { provider: 'railway' }, services: {} } } };
    expect(projectSpecSchema.parse(noDatabase).environments.production.database).toBeUndefined();
  });

  it('leaves an unknown host for schema validation to report', () => {
    expect(projectSpecSchema.safeParse(spec('unknown-host')).success).toBe(false);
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
    expect(registeredNativeProviders).toEqual(['railway']);
    for (const provider of registeredNativeProviders) {
      const connectivity = nativeDatabaseConnectivity[provider as keyof typeof nativeDatabaseConnectivity];
      expect(providerRegistry.getMetadata(provider)?.lifecycle?.databaseConnectivity).toEqual(connectivity);
    }
  });
});
