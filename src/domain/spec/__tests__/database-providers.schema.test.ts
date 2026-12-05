import { describe, expect, it } from 'vitest';
import { databaseSpecSchema, environmentSpecSchema } from '../spec.schema.js';

describe('database provider schema', () => {
  it.each([
    'railway',
    'cloudsql',
    'rds',
    'azure-postgres',
    'acme-postgres',
  ] as const)('accepts stable provider id %s for Postgres', (provider) => {
    expect(databaseSpecSchema.parse({ provider })).toEqual({ provider, engine: 'postgres' });
  });

  it('keeps malformed provider ids out of desired state', () => {
    expect(databaseSpecSchema.safeParse({ provider: 'AWS RDS' }).success).toBe(false);
    expect(databaseSpecSchema.safeParse({ provider: '../adapter' }).success).toBe(false);
  });

  it('keeps non-Postgres engines out of database desired state', () => {
    for (const engine of ['mongodb', 'mysql', 'redis']) {
      expect(databaseSpecSchema.safeParse({
        provider: 'external-database',
        engine,
      }).success).toBe(false);
    }
  });

  it('accepts a provider-neutral resilience declaration', () => {
    expect(databaseSpecSchema.parse({
      provider: 'cloudsql',
      resilience: {
        availability: 'regional',
        backups: { retainedBackups: 8, pitrRetentionDays: 7 },
        replicas: { analytics: { region: 'us-west1', tier: 'db-custom-2-7680' } },
      },
    })).toMatchObject({
      provider: 'cloudsql',
      resilience: {
        availability: 'regional',
        backups: { retainedBackups: 8, pitrRetentionDays: 7 },
        replicas: { analytics: { region: 'us-west1', tier: 'db-custom-2-7680' } },
      },
    });
  });

  it('defaults an explicitly declared backup policy and rejects unsafe retention', () => {
    expect(databaseSpecSchema.parse({
      provider: 'cloudsql',
      resilience: { backups: {} },
    }).resilience?.backups).toEqual({ retainedBackups: 8, pitrRetentionDays: 7 });
    expect(databaseSpecSchema.safeParse({
      provider: 'cloudsql',
      resilience: { backups: { retainedBackups: 7, pitrRetentionDays: 7 } },
    }).success).toBe(false);
  });

  it('rejects replica names that cannot map to stable runtime keys', () => {
    expect(databaseSpecSchema.safeParse({
      provider: 'cloudsql',
      resilience: { replicas: { 'Analytics DB': {} } },
    }).success).toBe(false);
  });

  it('rejects removed database.freshInitialization with clear upgrade guidance', () => {
    const parsed = environmentSpecSchema.safeParse({
      hosting: { provider: 'railway' },
      database: {
        provider: 'railway',
        freshInitialization: { id: 'init-1', discardExistingData: true },
      },
      services: {
        web: { startCommand: 'npm start', healthCheckPath: '/health' },
      },
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.path.join('.') === 'database.freshInitialization'
        && issue.message.includes('database.freshInitialization has been removed'))).toBe(true);
    }
  });

  it('rejects removed database.resilience.checkpoint with clear upgrade guidance', () => {
    const parsed = databaseSpecSchema.safeParse({
      provider: 'railway',
      resilience: { checkpoint: { id: 'pre-release' } },
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.path.join('.') === 'resilience.checkpoint'
        && issue.message.includes('database.resilience.checkpoint has been removed'))).toBe(true);
    }
  });
});
