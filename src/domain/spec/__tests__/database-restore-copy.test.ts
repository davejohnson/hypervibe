import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../spec.schema.js';

const at = '2026-05-01T12:30:00Z';
function spec(provider: string, database: unknown) {
  return projectSpecSchema.safeParse({ version: 1, project: 'recovery-test', environments: {
    production: { hosting: { provider }, database },
  } });
}
describe('requesting a separate PostgreSQL recovery copy', () => {
  it.each(['cloudrun', 'aws', 'azure'])('reads the same request for %s', cloud => {
    const parsed = spec(cloud, { restoreCopy: { at } });
    expect(parsed.success && parsed.data.environments.production.database?.restoreCopy)
      .toEqual({ at });
  });
  it('uses a standard backup ID only with the project’s Cloud SQL instance', () => {
    expect(spec('cloudrun', { restoreCopy: { backupRunId: '123456' } }).success).toBe(true);
    expect(spec('cloudrun', { restoreCopy: { at, backupRunId: '123456' } }).success).toBe(false);
    for (const cloud of ['aws', 'azure']) expect(spec(cloud, { restoreCopy: { backupRunId: '123456' } }).success).toBe(false);
  });
  it('rejects an ambiguous time, an arbitrary destination or unsupported hosting', () => {
    expect(spec('aws', { restoreCopy: { at: 'yesterday' } }).success).toBe(false);
    expect(spec('aws', { restoreCopy: { at: '2999-01-01T12:00:00Z' } }).success).toBe(false);
    expect(spec('cloudrun', { restoreCopy: { backupRunId: '9999999999999999999' } }).success).toBe(false);
    expect(spec('azure', { restoreCopy: { name: '../database', at } }).success).toBe(false);
    expect(spec('railway', { restoreCopy: { at } }).success).toBe(false);
  });
});
