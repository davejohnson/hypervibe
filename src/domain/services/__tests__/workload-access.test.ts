import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import { engineSecretId } from '../engine-secret-id.js';
import {
  resolveEnvironmentWorkloadAccess,
  workloadReadersForSecret,
  workloadReceivesSecret,
} from '../workload-access.js';

const hypervibeSecret = (environments: string[]) => ({
  ownership: 'hypervibe' as const,
  generator: 'random-base64url-32-v1' as const,
  generation: 1,
  environments,
});
const delegatedSecret = (environments: string[], services?: string[]) => ({
  ownership: 'delegated' as const,
  principal: 'owner',
  environments,
  ...(services ? { services } : {}),
});

function gcpSpec(overrides: Record<string, unknown> = {}) {
  return projectSpecSchema.parse({
    version: 1,
    project: 'workload-demo',
    environments: {
      staging: {
        hosting: { provider: 'cloudrun', region: 'us-central1', gcpProjectId: 'demo-gcp-project' },
        database: { provider: 'cloudsql', placement: 'dedicated' },
        cache: { provider: 'memorystore' },
        storage: {
          uploads: { provider: 'gcs', type: 'bucket', region: 'us-central1', access: 's3', injectInto: ['worker'] },
          assets: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: ['web'] },
        },
        migrations: { mode: 'releaseCommand', command: 'npm run migrate' },
        services: {
          web: { workloadKind: 'web' },
          worker: { workloadKind: 'worker' },
          cron: { workloadKind: 'cron', cronSchedule: '0 * * * *', startCommand: 'npm run cron' },
        },
      },
    },
    secrets: {
      SESSION_SECRET: hypervibeSecret(['staging']),
      OPENAI_API_KEY: delegatedSecret(['staging']),
      NPM_TOKEN: delegatedSecret(['staging']),
    },
    ...overrides,
  });
}

describe('resolveEnvironmentWorkloadAccess', () => {
  it('resolves shared defaults, managed connections, build token exclusion, and release-job inheritance', () => {
    const spec = gcpSpec();
    const access = resolveEnvironmentWorkloadAccess(spec, 'staging', {
      importedSecrets: ['LEGACY_API_KEY', 'NPM_TOKEN', 'OPENAI_API_KEY'],
      secretContainerId: engineSecretId,
    });

    expect(access.provider).toBe('cloudrun');
    expect(access.isolationMode).toBe('shared');
    expect(access.dedicatedWorkloads).toEqual([]);
    expect(access.scopedStoredSecrets).toEqual({});
    expect(access.problems).toEqual([]);

    expect(access.workloads.web).toEqual({
      name: 'web',
      workloadKind: 'web',
      identity: { kind: 'shared' },
      storedAppSecrets: ['OPENAI_API_KEY', 'SESSION_SECRET'],
      importedAppSecrets: ['LEGACY_API_KEY'],
      federatedCredentials: [],
      managedConnections: {
        database: true,
        cache: true,
        s3Storage: [],
        nativeStorage: ['assets'],
      },
      isReleaseCommandOwner: true,
    });

    expect(access.workloads.worker).toMatchObject({
      name: 'worker',
      workloadKind: 'worker',
      identity: { kind: 'shared' },
      storedAppSecrets: ['OPENAI_API_KEY', 'SESSION_SECRET'],
      importedAppSecrets: ['LEGACY_API_KEY'],
      managedConnections: {
        database: true,
        cache: true,
        s3Storage: ['uploads'],
        nativeStorage: [],
      },
      isReleaseCommandOwner: false,
    });

    expect(access.secretReaders.NPM_TOKEN).toEqual([]);
    expect(access.releaseJob).toEqual({
      inheritedFrom: 'web',
      identity: { kind: 'shared' },
      storedAppSecrets: ['OPENAI_API_KEY', 'SESSION_SECRET'],
      importedAppSecrets: ['LEGACY_API_KEY'],
      managedConnections: access.workloads.web!.managedConnections,
    });
  });

  it('resolves GCP per-secret dedicated identities with explicit app secret allowlists and zero-secret federation', () => {
    const base = gcpSpec();
    base.environments.staging!.hosting.gcpRuntimeSecretGrants = 'per-secret';
    base.environments.staging!.services.worker!.gcpRuntimeIdentity = 'dedicated';
    base.environments.staging!.services.worker!.gcpRuntimeAppSecrets = ['OPENAI_API_KEY'];

    const restricted = resolveEnvironmentWorkloadAccess(base, 'staging', {
      importedSecrets: ['LEGACY_API_KEY'],
      secretContainerId: engineSecretId,
    });

    expect(restricted.isolationMode).toBe('gcp-per-secret');
    expect(restricted.dedicatedWorkloads).toEqual(['worker']);
    expect(restricted.workloads.worker).toMatchObject({
      identity: { kind: 'dedicated', reasons: ['explicit'] },
      storedAppSecrets: ['OPENAI_API_KEY'],
      importedAppSecrets: [],
      appSecretSelection: ['OPENAI_API_KEY'],
      managedConnections: { database: true, cache: true, s3Storage: ['uploads'], nativeStorage: [] },
    });
    expect(restricted.workloads.web).toMatchObject({
      identity: { kind: 'shared' },
      storedAppSecrets: ['OPENAI_API_KEY', 'SESSION_SECRET'],
      importedAppSecrets: ['LEGACY_API_KEY'],
    });
    expect(restricted.secretReaders.SESSION_SECRET).toEqual(['cron', 'web']);
    expect(restricted.secretReaders.OPENAI_API_KEY).toEqual(['cron', 'web', 'worker']);
    expect(restricted.releaseJob?.inheritedFrom).toBe('web');
    expect(restricted.releaseJob?.identity).toEqual({ kind: 'shared' });

    // Switch OPENAI_API_KEY to federated OIDC and empty app secrets allowlist.
    const federated = projectSpecSchema.parse({
      ...base,
      environments: {
        staging: {
          ...base.environments.staging!,
          services: {
            ...base.environments.staging!.services,
            worker: {
              ...base.environments.staging!.services.worker!,
              gcpRuntimeAppSecrets: [],
            },
          },
        },
      },
      secrets: {
        SESSION_SECRET: hypervibeSecret(['staging']),
        OPENAI_API_KEY: {
          ownership: 'federated',
          provider: 'openai',
          environments: ['staging'],
          services: ['worker'],
          federation: {
            identityProviderId: 'idp_123',
            serviceAccountId: 'sa_123',
            audience: 'https://api.openai.com/v1',
          },
        },
      },
    });

    const fedAccess = resolveEnvironmentWorkloadAccess(federated, 'staging', {
      importedSecrets: ['LEGACY_API_KEY'],
      secretContainerId: engineSecretId,
    });
    expect(fedAccess.isolationMode).toBe('gcp-per-secret');
    expect(fedAccess.workloads.worker).toMatchObject({
      identity: { kind: 'dedicated', reasons: ['explicit', 'federated-credential'] },
      storedAppSecrets: [],
      importedAppSecrets: [],
      appSecretSelection: [],
      federatedCredentials: ['OPENAI_API_KEY'],
      managedConnections: { database: true, cache: true, s3Storage: ['uploads'], nativeStorage: [] },
    });
    expect(fedAccess.workloads.web!.federatedCredentials).toEqual([]);
    expect(fedAccess.secretReaders.OPENAI_API_KEY).toEqual(['worker']);
    expect(fedAccess.releaseJob?.storedAppSecrets).toEqual(['SESSION_SECRET']);
    expect(fedAccess.problems).toEqual([]);
  });

  it('resolves GCP project-exclusions mode and AWS / Azure dedicated identities consistently', () => {
    const gcpExclusion = gcpSpec({
      secrets: {
        SESSION_SECRET: hypervibeSecret(['staging']),
        WORKER_KEY: delegatedSecret(['staging'], ['worker']),
      },
    });
    const gcpAccess = resolveEnvironmentWorkloadAccess(gcpExclusion, 'staging', {
      secretContainerId: engineSecretId,
    });
    expect(gcpAccess.isolationMode).toBe('gcp-project-exclusions');
    expect(gcpAccess.dedicatedWorkloads).toEqual(['worker']);
    expect(gcpAccess.scopedStoredSecrets).toEqual({ WORKER_KEY: ['worker'] });
    expect(gcpAccess.workloads.worker!.identity).toEqual({ kind: 'dedicated', reasons: ['scoped-secret'] });
    expect(gcpAccess.workloads.web!.storedAppSecrets).toEqual(['SESSION_SECRET']);
    expect(gcpAccess.workloads.worker!.storedAppSecrets).toEqual(['SESSION_SECRET', 'WORKER_KEY']);
    expect(gcpAccess.releaseJob!.storedAppSecrets).toEqual(['SESSION_SECRET']);

    for (const [provider, expectedMode] of [
      ['aws', 'aws-task-roles'],
      ['azure', 'azure-managed-identities'],
    ] as const) {
      const spec = projectSpecSchema.parse({
        version: 1,
        project: `${provider}-demo`,
        environments: {
          prod: {
            hosting: { provider, region: provider === 'aws' ? 'us-east-1' : 'eastus' },
            services: {
              web: { workloadKind: 'web' },
              worker: { workloadKind: 'worker' },
              ai: { workloadKind: 'worker' },
            },
          },
        },
        secrets: {
          SHARED_SECRET: hypervibeSecret(['prod']),
          WORKER_SECRET: delegatedSecret(['prod'], ['worker']),
          OPENAI_API_KEY: {
            ownership: 'federated',
            provider: 'openai',
            environments: ['prod'],
            services: ['ai'],
            federation: {
              identityProviderId: 'idp_123',
              serviceAccountId: 'sa_123',
              audience: provider === 'azure' ? 'api://00000000-0000-4000-8000-000000000001' : 'https://api.openai.com/v1',
            },
          },
        },
      });
      const access = resolveEnvironmentWorkloadAccess(spec, 'prod');
      expect(access.isolationMode).toBe(expectedMode);
      const migrated = resolveEnvironmentWorkloadAccess(spec, 'prod', { importedSecrets: ['OPENAI_API_KEY', 'LEGACY_KEY'] });
      expect(migrated.workloads.ai!.importedAppSecrets).toEqual(['LEGACY_KEY']);
      expect(migrated.workloads.ai!.federatedCredentials).toEqual(['OPENAI_API_KEY']);
      expect(access.dedicatedWorkloads).toEqual(['ai', 'worker']);
      expect(access.scopedStoredSecrets).toEqual({ WORKER_SECRET: ['worker'] });
      expect(access.workloads.ai!.identity).toEqual({ kind: 'dedicated', reasons: ['federated-credential'] });
      expect(access.workloads.worker!.identity).toEqual({ kind: 'dedicated', reasons: ['scoped-secret'] });
      expect(access.workloads.web!.identity).toEqual({ kind: 'shared' });
      expect(access.secretReaders).toEqual({
        OPENAI_API_KEY: ['ai'],
        SHARED_SECRET: ['ai', 'web', 'worker'],
        WORKER_SECRET: ['worker'],
      });
    }
  });

  it('detects normalized secret-container ID collisions across all isolated modes including scoped secrets without gcpRuntimeAppSecrets', () => {
    // 1. Scoped secret (project-exclusions mode) with NO gcpRuntimeAppSecrets — previously bypassed collision check!
    const scopedCollisionSpec = gcpSpec({
      secrets: {
        MODEL_KEY: delegatedSecret(['staging'], ['worker']),
        MODEL__KEY: delegatedSecret(['staging']),
      },
    });
    const scopedAccess = resolveEnvironmentWorkloadAccess(scopedCollisionSpec, 'staging', {
      secretContainerId: engineSecretId,
    });
    expect(scopedAccess.problems).toContainEqual(expect.objectContaining({
      code: 'secret_id_collision',
      message: expect.stringContaining('MODEL__KEY and MODEL_KEY'),
    }));

    // 2. Dedicated identity without gcpRuntimeAppSecrets colliding with managed DATABASE_URL via imported secret.
    const dedicatedSpec = gcpSpec();
    dedicatedSpec.environments.staging!.hosting.gcpRuntimeSecretGrants = 'per-secret';
    dedicatedSpec.environments.staging!.services.worker!.gcpRuntimeIdentity = 'dedicated';
    const importedCollision = resolveEnvironmentWorkloadAccess(dedicatedSpec, 'staging', {
      importedSecrets: ['DATABASE__URL'],
      secretContainerId: engineSecretId,
    });
    expect(importedCollision.problems).toContainEqual(expect.objectContaining({
      code: 'secret_id_collision',
      message: expect.stringContaining('DATABASE__URL and DATABASE_URL'),
    }));

    // 3. Pending imported secret colliding with managed REDIS_URL.
    const pendingCollision = resolveEnvironmentWorkloadAccess(dedicatedSpec, 'staging', {
      pendingImportedSecrets: ['REDIS__URL'],
      secretContainerId: engineSecretId,
    });
    expect(pendingCollision.problems).toContainEqual(expect.objectContaining({
      code: 'secret_id_collision',
      message: expect.stringContaining('REDIS__URL and REDIS_URL'),
    }));

    // 4. App secret colliding with S3 storage managed secret key.
    const s3Collision = resolveEnvironmentWorkloadAccess(dedicatedSpec, 'staging', {
      importedSecrets: ['uploads__AWS_ACCESS_KEY_ID'],
      secretContainerId: engineSecretId,
    });
    expect(s3Collision.problems).toContainEqual(expect.objectContaining({
      code: 'secret_id_collision',
      message: expect.stringContaining('uploads_AWS_ACCESS_KEY_ID'),
    }));

    // 5. Shared environment with build token colliding with a runtime secret is blocked (prevents leaking build credentials).
    const buildTokenCollisionSpec = gcpSpec({
      secrets: {
        NPM_TOKEN: delegatedSecret(['staging']),
        NPM__TOKEN: delegatedSecret(['staging']),
      },
    });
    const buildTokenAccess = resolveEnvironmentWorkloadAccess(buildTokenCollisionSpec, 'staging', {
      secretContainerId: engineSecretId,
    });
    expect(buildTokenAccess.problems).toContainEqual(expect.objectContaining({
      code: 'secret_id_collision',
      message: expect.stringContaining('build-only package token'),
    }));

    // 6. Per-secret runtime grants with only shared workloads also catches normalized secret ID collisions.
    const perSecretShared = gcpSpec({
      secrets: {
        MODEL_KEY: delegatedSecret(['staging']),
        MODEL__KEY: delegatedSecret(['staging']),
      },
    });
    perSecretShared.environments.staging!.hosting.gcpRuntimeSecretGrants = 'per-secret';
    expect(resolveEnvironmentWorkloadAccess(perSecretShared, 'staging', {
      secretContainerId: engineSecretId,
    }).problems).toContainEqual(expect.objectContaining({
      code: 'secret_id_collision',
    }));

    // 7. Shared non-isolated environment without per-secret grants or build tokens does not trigger isolated collision checks.
    const sharedSpec = gcpSpec({
      secrets: {
        MODEL_KEY: delegatedSecret(['staging']),
        MODEL__KEY: delegatedSecret(['staging']),
      },
    });
    const sharedAccess = resolveEnvironmentWorkloadAccess(sharedSpec, 'staging', {
      secretContainerId: engineSecretId,
    });
    expect(sharedAccess.problems).toEqual([]);
  });

  it('reports zero runtime readers for build tokens on engine-managed clouds while keeping Railway behavior', () => {
    const gcp = gcpSpec();
    expect(resolveEnvironmentWorkloadAccess(gcp, 'staging').secretReaders.NPM_TOKEN).toEqual([]);
    expect(workloadReadersForSecret(gcp, 'staging', 'NPM_TOKEN')).toEqual([]);

    const railway = resolveEnvironmentWorkloadAccess({
      environments: {
        prod: { hosting: { provider: 'railway' }, services: { web: {}, worker: {} } },
      },
      secrets: {
        NPM_TOKEN: delegatedSecret(['prod']),
      },
    }, 'prod');
    expect(railway.secretReaders.NPM_TOKEN).toEqual(['web', 'worker']);
  });

  it('reports unsupported provider, mixed GCP grant modes, on-demand worker isolation, and schema constraints', () => {
    const railwayAccess = resolveEnvironmentWorkloadAccess({
      environments: {
        prod: { hosting: { provider: 'railway' }, services: { web: {}, worker: {} } },
      },
      secrets: {
        STRIPE_KEY: { ownership: 'delegated', environments: ['prod'], services: ['worker'] },
      },
    }, 'prod');
    expect(railwayAccess.problems).toContainEqual(expect.objectContaining({
      code: 'unsupported_provider',
      secretKey: 'STRIPE_KEY',
    }));

    const mixedGcp = resolveEnvironmentWorkloadAccess({
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', gcpRuntimeSecretGrants: 'per-secret' },
          services: {
            web: { workloadKind: 'web' },
            worker: { workloadKind: 'worker', onDemand: { pendingWorkQuery: 'SELECT 1' } },
          },
        },
      },
      secrets: {
        WORKER_KEY: { ownership: 'delegated', environments: ['staging'], services: ['worker'] },
      },
    }, 'staging');
    expect(mixedGcp.problems.map((p) => p.code)).toEqual(
      expect.arrayContaining(['mixed_gcp_grant_modes', 'on_demand_worker_isolation'])
    );

    const invalidDedicated = resolveEnvironmentWorkloadAccess({
      environments: {
        staging: {
          hosting: { provider: 'cloudrun' },
          services: {
            web: { workloadKind: 'web', gcpRuntimeIdentity: 'dedicated', gcpRuntimeAppSecrets: ['MISSING_KEY'] },
          },
        },
      },
      secrets: {},
    }, 'staging');
    expect(invalidDedicated.problems.map((p) => p.code)).toEqual(
      expect.arrayContaining(['dedicated_identity_constraint', 'invalid_app_secret_selection'])
    );
  });

  it('keeps workloadReceivesSecret and workloadReadersForSecret consistent for undeclared migrated keys and connections', () => {
    const spec = gcpSpec();
    spec.environments.staging!.hosting.gcpRuntimeSecretGrants = 'per-secret';
    spec.environments.staging!.services.worker!.gcpRuntimeIdentity = 'dedicated';
    spec.environments.staging!.services.worker!.gcpRuntimeAppSecrets = [];

    expect(workloadReceivesSecret(spec, 'staging', 'UNDECLARED_MIGRATED', 'worker', 'app')).toBe(false);
    expect(workloadReceivesSecret(spec, 'staging', 'UNDECLARED_MIGRATED', 'web', 'app')).toBe(true);
    expect(workloadReceivesSecret(spec, 'staging', 'DATABASE_URL', 'worker', 'connection')).toBe(true);
    expect(workloadReadersForSecret(spec, 'staging', 'UNDECLARED_MIGRATED')).toEqual(['cron', 'web']);
  });
});
