import { reviewedOperationProviders } from './operations-scope.js';
import { describe, expect, it } from 'vitest';
import '../../src/application/providers.js';
import { providerRegistry } from '../../src/domain/registry/provider.registry.js';
import type { BranchDeployTarget } from '../../src/domain/ports/ci-deploy.port.js';

/** Explicit reviewed scope. Implementation flags, not live certifications.
 * Native semantic evidence and limitations: docs/recovery-contract.md.
 * Registry equality makes an added provider require an explicit review.
 */
const databases = [
  { provider: 'railway', drill: false, drillExecutor: false },
  { provider: 'cloudsql', drill: false, drillExecutor: false },
  { provider: 'rds', drill: false, drillExecutor: false },
  { provider: 'azure-postgres', drill: false, drillExecutor: false },
] as const;
const hosts = [
  { provider: 'railway', immutableRollback: true },
  { provider: 'cloudrun', immutableRollback: false },
  { provider: 'aws', immutableRollback: false },
  { provider: 'azure', immutableRollback: false },
] as const;

describe('named provider recovery contract coverage', () => {
  it('reviews every registered database and hosting provider explicitly', () => {
    expect(databases.map(row => row.provider).sort()).toEqual(reviewedOperationProviders('database'));
    expect(hosts.map(row => row.provider).sort()).toEqual(reviewedOperationProviders('hosting'));
  });

  it.each(databases)('$provider advertises only its implemented drill paths', ({ provider, drill, drillExecutor }) => {
    const metadata = providerRegistry.getMetadata(provider)!;
    expect(metadata.lifecycle?.databaseResilience?.restoreDrills === true).toBe(drill);
    expect(Boolean(metadata.orchestration?.databaseRestoreDrill)).toBe(drillExecutor);
  });

  it.each(hosts)('$provider compiles the reviewed immutable rollback capability', ({ provider, immutableRollback }) => {
    const target: BranchDeployTarget = { environmentName: 'production', kind: 'production', branch: 'main',
      autoDeployOnPush: false, serviceNames: ['web'], providerServiceIds: [], runtime: { kind: 'node', version: '24' },
      ...(provider === 'cloudrun' ? { providerScope: { projectId: 'review-project', region: 'us-central1' },
        providerRegion: 'us-central1' } : {}),
    };
    const renderer = providerRegistry.getMetadata(provider)?.orchestration?.ci;
    if (!renderer) {
      expect(immutableRollback).toBe(false);
      return;
    }
    const recipe = renderer.buildGitHubActionsSteps(target);
    expect(Boolean(recipe.releaseImageUri)).toBe(immutableRollback);
  });

  it.each(['aws', 'azure'])('%s engine access does not advertise legacy rollback or private recovery executors', provider => {
    const metadata = providerRegistry.getMetadata(provider)!;
    expect(metadata.orchestration?.ci).toBeUndefined();
    expect(metadata.lifecycle?.hosting?.recoveryTasks).toBeUndefined();
  });
});
