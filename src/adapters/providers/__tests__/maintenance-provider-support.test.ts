import { describe, expect, it } from 'vitest';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';
import { CloudRunAdapter } from '../gcp/cloudrun.adapter.js';

describe('hosting maintenance provider support', () => {
  it('does not advertise Cloud Run maintenance while engine support is unavailable', () => {
    expect(new CloudRunAdapter().capabilities.supportsMaintenance).toBe(false);
    expect(providerRegistry.getMetadata('cloudrun')?.lifecycle?.hosting?.maintenance).toBeUndefined();
  });
});
