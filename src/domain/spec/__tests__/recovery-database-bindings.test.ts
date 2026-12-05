import { describe, expect, it } from 'vitest';
import { mergeRepoPlatformBindings } from '../repo-bindings-file.js';
import { projectRecoveryDatabases, recoveryDatabaseBindings } from '../../services/recovery-database-bindings.js';
import type { Component } from '../../entities/component.entity.js';

describe('portable non-secret database recovery bindings', () => {
  it('includes retained bound PostgreSQL components while excluding another environment and non-database components', () => {
    const base: Component = { id: 'retained-db', environmentId: 'env', type: 'postgres', externalId: 'old-db',
      bindings: { provider: 'railway', retired: true, password: 'secret' }, createdAt: new Date(), updatedAt: new Date() };
    expect(projectRecoveryDatabases([base, { ...base, id: 'foreign', environmentId: 'different' },
      { ...base, id: 'cache', type: 'redis' }, { ...base, id: 'unbound', externalId: null }], 'env'))
      .toEqual([{ componentId: 'retained-db', provider: 'railway', engine: 'postgres', externalId: 'old-db' }]);
  });

  it.each([null, {}, [{ componentId: 'id', provider: 'railway', engine: 'postgres', externalId: 'postgres://secret' }],
    [{ componentId: 'id', provider: 'railway', engine: 'postgres', externalId: 'db', resourceKind: 'postgres://secret' }],
    [{ componentId: 'id', provider: 'railway', engine: 'postgres', externalId: 'db', password: 'secret' }]])(
    'rejects malformed portable identities before sanitizer/import: %j', value => {
      expect(() => recoveryDatabaseBindings(value)).toThrow(/recovery database/i);
      expect(() => mergeRepoPlatformBindings({}, { recoveryDatabases: value })).toThrow(/recovery database/i);
    });
});
