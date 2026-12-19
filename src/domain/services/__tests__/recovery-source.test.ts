import { describe, expect, it } from 'vitest';
import { recoverySourceIdentitySchema, recoverySourceIdentityMatches } from '../recovery-source.js';
import type { RecoverySourceIdentity } from '../../ports/recovery-source.port.js';
import '../../../application/providers.js';
import { providerRegistry } from '../../registry/provider.registry.js';

// Reconstructed identities from the eight native models checked in
// docs/recovery-contract.md, not claims that recovery adapters exist for all.
const sources: RecoverySourceIdentity[] = [
  { provider: 'railway', primaryExternalId: 'service', providerScope: { projectId: 'project', environmentId: 'production' }, resourceIdentity: { volumeId: 'volume', volumeInstanceId: 'instance' } },
  { provider: 'cloudsql', primaryExternalId: 'instance', providerScope: { projectId: 'project', region: 'us-central1' }, resourceIdentity: {} },
  { provider: 'rds', primaryExternalId: 'arn:aws:rds:us-east-1:123456789012:db:primary', providerScope: { accountId: '123456789012', region: 'us-east-1' }, resourceIdentity: {} },
  { provider: 'azure-postgres', primaryExternalId: '/subscriptions/sub/resourceGroups/group/providers/Microsoft.DBforPostgreSQL/flexibleServers/primary', providerScope: { subscriptionId: 'sub', resourceGroup: 'group' }, resourceIdentity: {} },
];

describe('shared recovery identity contract', () => {
  it('covers the native identity of every named database provider', () => {
    const operationalDatabases = providerRegistry.all()
      .filter(provider => provider.metadata.maturity?.lifecycle?.database)
      .map(provider => provider.metadata.name).sort();
    expect(sources.map(source => source.provider).sort()).toEqual(operationalDatabases);
  });
  it.each(sources)('represents $provider without fabricating another provider\'s coordinates', source => {
    expect(recoverySourceIdentitySchema.parse(source)).toEqual(source);
    expect(recoverySourceIdentityMatches(source, structuredClone(source))).toBe(true);
    expect(recoverySourceIdentityMatches(source, { ...source, primaryExternalId: 'other' })).toBe(false);
    expect(recoverySourceIdentityMatches(source, { ...source, provider: 'another-provider' })).toBe(false);
    for (const key of Object.keys(source.providerScope)) {
      expect(recoverySourceIdentityMatches(source, { ...source, providerScope: { ...source.providerScope, [key]: 'another-scope' } })).toBe(false);
    }
    for (const key of Object.keys(source.resourceIdentity)) {
      expect(recoverySourceIdentityMatches(source, { ...source, resourceIdentity: { ...source.resourceIdentity, [key]: 'another-resource' } })).toBe(false);
    }
  });

  it('rejects secret-bearing coordinates', () => {
    expect(() => recoverySourceIdentitySchema.parse({ ...sources[1], providerScope: { projectId: 'project', password: 'private' } })).toThrow();
    expect(() => recoverySourceIdentitySchema.parse({ ...sources[1], resourceIdentity: { connectionString: 'private' } })).toThrow();
  });
});
