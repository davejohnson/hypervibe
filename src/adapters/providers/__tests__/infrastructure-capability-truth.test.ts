import { describe, expect, it } from 'vitest';
import '../../../application/providers.js';
import { CloudRunAdapter } from '../gcp/cloudrun.adapter.js';
import { supportsManagedQueues } from '../../../domain/ports/queue.port.js';
import { supportsStorageLifecycle, supportsStorageOperations } from '../../../domain/ports/storage.port.js';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';
import { S3StorageAdapter } from '../aws/s3.adapter.js';
import { AzureBlobStorageAdapter } from '../azure/azure-blob.adapter.js';
import { GcsStorageAdapter } from '../gcp/gcs.adapter.js';

describe('production infrastructure capability truth', () => {
  it('registers no imperative queue providers now that queues are OpenTofu-managed', () => {
    expect(providerRegistry.namesFor('queue')).toEqual([]);
    expect(providerRegistry.namesForMutation('queue')).toEqual([]);
    expect(supportsManagedQueues(new CloudRunAdapter())).toBe(false);
  });

  it('keeps cloud object operations separate from resource lifecycle admission', () => {
    const adapters = new Map<string, unknown>([
      ['s3', new S3StorageAdapter()], ['azureblob', new AzureBlobStorageAdapter()],
      ['gcs', new GcsStorageAdapter()],
    ]);
    expect([...adapters.keys()].sort()).toEqual(providerRegistry.namesFor('storage').sort());
    expect(providerRegistry.namesForMutation('storage')).toEqual([]);
    for (const [provider, adapter] of adapters) {
      expect(supportsStorageOperations(adapter), provider).toBe(true);
      expect(supportsStorageLifecycle(adapter), provider).toBe(false);
    }
  });

  it('registers no imperative cache providers now that caches are OpenTofu-managed', () => {
    expect(providerRegistry.namesFor('cache')).toEqual([]);
    expect(providerRegistry.namesForMutation('cache')).toEqual([]);
    for (const provider of ['railway', 'memorystore', 'elasticache', 'azure-managed-redis']) expect(providerRegistry.get(provider)).toBeUndefined();
  });
});
