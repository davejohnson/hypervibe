import { describe, expect, it } from 'vitest';
import '../../../application/providers.js';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';

describe('production hosting capability truth', () => {
  it('registers no imperative hosting lifecycle providers now that all clouds use OpenTofu', () => {
    expect(providerRegistry.namesFor('hosting')).toEqual([]);
    expect(providerRegistry.get('railway')).toBeUndefined();
  });
});
