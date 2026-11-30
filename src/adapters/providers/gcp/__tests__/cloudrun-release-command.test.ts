import { describe, expect, it } from 'vitest';
import { cloudRunMigrationJobName } from '../cloudrun-release-command.js';

describe('Cloud Run release command identities', () => {
  it('keeps readable short migration job names', () => {
    expect(cloudRunMigrationJobName('hypervibe-staging-web'))
      .toBe('hypervibe-staging-web-migration');
  });

  it('hashes the full service identity when truncation could collide', () => {
    const sharedPrefix = 'hypervibe-production-service-with-a-very-long-shared-prefix-';
    const first = cloudRunMigrationJobName(`${sharedPrefix}alpha`);
    const second = cloudRunMigrationJobName(`${sharedPrefix}bravo`);

    expect(first).not.toBe(second);
    expect(first.length).toBeLessThanOrEqual(63);
    expect(second.length).toBeLessThanOrEqual(63);
    expect(first).toMatch(/-[0-9a-f]{10}-migration$/);
    expect(second).toMatch(/-[0-9a-f]{10}-migration$/);
  });
});
