import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { awsWorkloadRoleArn } from '../../adapters/providers/aws/aws-secret-scope.js';
import { buildAwsConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { buildAzureEnvironmentConfiguration } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { buildCiReleaseConfiguration, ciReleaseIdentity } from '../../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { buildCloudRunConfiguration } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { composeGcpProjectConfiguration } from '../../adapters/providers/gcp/tofu/project-setup-executor.js';
import { buildSecretScopeConfiguration } from '../../adapters/providers/gcp/tofu/secret-scope-setup.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { credentialRuntimeServices } from '../../domain/services/credential-runtime-consumers.js';
import { engineSecretId } from '../../domain/services/engine-secret-id.js';
import { gcpSecretScopeDescriptor, gcpServiceIdentityEmail } from '../../domain/services/gcp-secret-scope.js';
import { resolveEnvironmentWorkloadAccess } from '../../domain/services/workload-access.js';
import { federatedConflictingRuntimeSecretKeys } from '../../domain/services/workload-identity-federation.js';
import { projectSpecSchema, type ProjectSpec } from '../../domain/spec/spec.schema.js';
import { createCommandContext } from '../context.js';
import { gcpRuntimeSecretScopeBlocker } from '../gcp-environment-runtime.js';
import { prepareGcpSecretScope } from '../gcp-secret-scope.js';
import { buildEngineInput } from '../infrastructure-engine.js';
import { buildAwsEngineInput } from '../infrastructure-engine-aws.js';
import {
  azureEngineLayout,
  azureEnvironmentSecretKeys,
  azureFederatedIsolatedServices,
  azureSecretServices,
  buildAzureEngineInput,
} from '../infrastructure-engine-azure.js';
import { ownerAccessReview } from '../owner-access-review.js';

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

describe('cross-cloud workload-access lifecycle journey', () => {
  let tempDir: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-workload-journey-'));
    previousDataDir = process.env.HYPERVIBE_DATA_DIR;
    process.env.HYPERVIBE_DATA_DIR = tempDir;
    SecretStore.resetInstance();
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
  });

  afterEach(() => {
    SecretStore.resetInstance();
    SqliteAdapter.resetInstance();
    if (previousDataDir === undefined) delete process.env.HYPERVIBE_DATA_DIR;
    else process.env.HYPERVIBE_DATA_DIR = previousDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('walks GCP from shared identity -> dedicated restricted worker -> CI actAs -> AI OIDC federation -> rollback', () => {
    const gcpProjectId = 'journey-gcp-project';
    const deployEmail = `hypervibe-deploy@${gcpProjectId}.iam.gserviceaccount.com`;
    const runtimeEmail = `hypervibe-runtime@${gcpProjectId}.iam.gserviceaccount.com`;
    const workerEmail = gcpServiceIdentityEmail(gcpProjectId, 'staging', 'worker');
    const ciEmail = ciReleaseIdentity(gcpProjectId);

    const project = new ProjectRepository().create({
      name: 'journey-app',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'https://github.com/example/journey-app.git',
    });
    const envRecord = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: { provider: 'cloudrun', projectId: gcpProjectId, environmentId: 'us-central1' },
    });
    const ctx = createCommandContext();

    const makeSpec = (stage: 'shared' | 'dedicated-static' | 'federated' | 'rollback'): ProjectSpec => projectSpecSchema.parse({
      version: 1,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      environments: {
        staging: {
          hosting: {
            provider: 'cloudrun',
            region: 'us-central1',
            gcpProjectId,
            ...(stage === 'dedicated-static' || stage === 'federated' || stage === 'rollback'
              ? { gcpRuntimeSecretGrants: 'per-secret' as const }
              : {}),
          },
          deploy: { strategy: 'branch', branch: 'main', autoDeploy: false },
          database: { provider: 'cloudsql', placement: 'dedicated' },
          storage: {
            uploads: { provider: 'gcs', type: 'bucket', region: 'us-central1', access: 's3', injectInto: ['web', 'worker'] },
          },
          migrations: { mode: 'releaseCommand', command: 'npm run migrate' },
          services: {
            web: { workloadKind: 'web' },
            worker: {
              workloadKind: 'worker',
              ...(stage === 'dedicated-static' ? { gcpRuntimeIdentity: 'dedicated' as const, gcpRuntimeAppSecrets: ['OPENAI_API_KEY'] } : {}),
              ...(stage === 'federated' ? { gcpRuntimeIdentity: 'dedicated' as const, gcpRuntimeAppSecrets: [] } : {}),
            },
          },
        },
      },
      secrets: {
        SESSION_SECRET: hypervibeSecret(['staging']),
        ...(stage === 'federated'
          ? {
            OPENAI_API_KEY: {
              ownership: 'federated',
              provider: 'openai',
              environments: ['staging'],
              services: ['worker'],
              federation: {
                identityProviderId: 'idp_journey',
                serviceAccountId: 'sa_journey',
                audience: 'https://api.openai.com/v1',
              },
            },
          }
          : stage === 'rollback'
            ? {}
            : { OPENAI_API_KEY: delegatedSecret(['staging']) }),
      },
    });

    const secretVersions = {
      SESSION_SECRET: '1',
      OPENAI_API_KEY: '1',
      LEGACY_TOKEN: '1',
      DATABASE_URL: '1',
      uploads_AWS_ACCESS_KEY_ID: '1',
      uploads_AWS_SECRET_ACCESS_KEY: '1',
    };
    const buildGcp = (
      spec: ProjectSpec,
      options: { serviceIdentities?: Record<string, string>; importedSecrets?: string[] } = {}
    ) => {
      const imported = options.importedSecrets ?? ['OPENAI_API_KEY', 'LEGACY_TOKEN'];
      const activeKeys = [
        'SESSION_SECRET',
        ...imported,
        'DATABASE_URL',
        'uploads_AWS_ACCESS_KEY_ID',
        'uploads_AWS_SECRET_ACCESS_KEY',
      ];
      const input = buildEngineInput(spec, 'staging', {
        gcpProjectId,
        region: 'us-central1',
        runtimeServiceAccountEmail: runtimeEmail,
        resourceNameFor: (name) => `staging-${name}`,
        databaseWired: true,
        s3WiredStorage: ['uploads'],
        importedSecrets: imported,
        secretVersions: Object.fromEntries(activeKeys.map((key) => [key, secretVersions[key as keyof typeof secretVersions] ?? '1'])),
        ...(options.serviceIdentities ? { serviceIdentities: options.serviceIdentities } : {}),
      });
      const envLabel = envRecord.id.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 63);
      const config = buildCloudRunConfiguration({
        ...input,
        runtimeServiceAccountEmail: runtimeEmail,
        ...(options.serviceIdentities ? { dedicatedRuntimeAccounts: Object.values(options.serviceIdentities) } : {}),
        environmentId: envRecord.id,
        secrets: activeKeys
          .map((key) => ({ secretId: engineSecretId('staging', key), labels: { 'managed-by': 'hypervibe', 'hv-environment': envLabel } })),
      });
      return { input, config };
    };

    // Stage 1: shared baseline.
    const sharedSpec = makeSpec('shared');
    const sharedAccess = resolveEnvironmentWorkloadAccess(sharedSpec, 'staging', {
      importedSecrets: ['OPENAI_API_KEY', 'LEGACY_TOKEN'],
      secretContainerId: engineSecretId,
    });
    expect(sharedAccess.isolationMode).toBe('shared');
    expect(sharedAccess.dedicatedWorkloads).toEqual([]);
    const sharedBuilt = buildGcp(sharedSpec);
    expect(sharedBuilt.input.services.map((s) => [s.logicalName, s.runtimeServiceAccountEmail])).toEqual([
      ['web', runtimeEmail],
      ['worker', runtimeEmail],
    ]);
    expect(Object.keys(sharedBuilt.input.services.find((s) => s.logicalName === 'worker')!.secretEnv!).sort()).toEqual([
      'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL', 'LEGACY_TOKEN', 'OPENAI_API_KEY', 'SESSION_SECRET',
    ]);

    // Stage 2: dedicated worker with restricted static app secrets + CI actAs composition.
    const dedicatedSpec = makeSpec('dedicated-static');
    new ProjectSpecRepository().insert(project.id, 1, dedicatedSpec);
    const dedicatedAccess = resolveEnvironmentWorkloadAccess(dedicatedSpec, 'staging', {
      importedSecrets: ['OPENAI_API_KEY', 'LEGACY_TOKEN'],
      secretContainerId: engineSecretId,
    });
    expect(dedicatedAccess.isolationMode).toBe('gcp-per-secret');
    expect(dedicatedAccess.dedicatedWorkloads).toEqual(['worker']);
    expect(dedicatedAccess.problems).toEqual([]);

    const descriptor = gcpSecretScopeDescriptor({
      spec: dedicatedSpec,
      gcpProjectId,
      runtimeServiceAccountEmail: runtimeEmail,
      environments: [{ name: 'staging', boundWorkloads: ['web', 'worker'], applied: {} }],
    });
    expect(descriptor.perSecret).toBe(true);
    expect(descriptor.identities).toEqual([expect.objectContaining({ environment: 'staging', service: 'worker', email: workerEmail })]);

    const secretScopeConfig = buildSecretScopeConfiguration({
      ...descriptor,
      projectNumber: '123456789',
      deployServiceAccountEmail: deployEmail,
      runtimeProjectRoles: [],
      ciReleaseServiceAccountEmail: ciEmail,
    });
    const ciConfig = buildCiReleaseConfiguration({
      projectId: gcpProjectId,
      projectNumber: '123456789',
      repository: 'example/journey-app',
      repositoryId: '999',
      releases: [{ environmentName: 'staging', branch: 'main', autoDeploy: false }],
      runtimeServiceAccountEmail: runtimeEmail,
    });
    const composed = composeGcpProjectConfiguration({ 'prepare-secret-scope': secretScopeConfig, 'ci-release': ciConfig });
    expect(JSON.stringify(composed.files)).toContain(workerEmail);
    expect(JSON.stringify(composed.files)).toContain(ciEmail);

    const dedicatedBuilt = buildGcp(dedicatedSpec, { serviceIdentities: { worker: workerEmail } });
    const dedicatedWorker = dedicatedBuilt.input.services.find((s) => s.logicalName === 'worker')!;
    const dedicatedWeb = dedicatedBuilt.input.services.find((s) => s.logicalName === 'web')!;
    expect(dedicatedWorker.runtimeServiceAccountEmail).toBe(workerEmail);
    expect(dedicatedWeb.runtimeServiceAccountEmail).toBe(runtimeEmail);
    expect(dedicatedBuilt.input.releaseJob?.runtimeServiceAccountEmail).toBe(runtimeEmail);
    expect(Object.keys(dedicatedWorker.secretEnv!).sort()).toEqual([
      'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL', 'OPENAI_API_KEY',
    ]);
    expect(Object.keys(dedicatedWeb.secretEnv!).sort()).toEqual([
      'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL', 'LEGACY_TOKEN', 'OPENAI_API_KEY', 'SESSION_SECRET',
    ]);
    expect(Object.keys(dedicatedBuilt.input.releaseJob!.secretEnv!).sort()).toEqual(
      Object.keys(dedicatedWeb.secretEnv!).sort()
    );
    // ownerAccessReview and credentialRuntimeServices agree with the generated config.
    const dedicatedReview = ownerAccessReview(ctx, project.id, envRecord, dedicatedSpec, 'staging');
    expect(dedicatedReview.declared?.secretReaders).toEqual([
      { name: 'OPENAI_API_KEY', services: ['web', 'worker'] },
      { name: 'SESSION_SECRET', services: ['web'] },
    ]);
    expect(credentialRuntimeServices(dedicatedSpec, 'staging', 'SESSION_SECRET')).toEqual(['web']);

    // Stage 3: verify static-key conflict is detected while OPENAI_API_KEY remains, then retire it cleanly.
    const federatedSpec = makeSpec('federated');
    expect(federatedConflictingRuntimeSecretKeys(federatedSpec, 'staging')).toContainEqual(expect.objectContaining({
      slotKey: 'OPENAI_API_KEY',
      secretKey: 'OPENAI_API_KEY',
    }));
    const federatedBuilt = buildGcp(federatedSpec, {
      serviceIdentities: { worker: workerEmail },
      importedSecrets: ['LEGACY_TOKEN'],
    });
    const fedWorker = federatedBuilt.input.services.find((s) => s.logicalName === 'worker')!;
    const fedWeb = federatedBuilt.input.services.find((s) => s.logicalName === 'web')!;
    expect(fedWorker.runtimeServiceAccountEmail).toBe(workerEmail);
    expect(Object.keys(fedWorker.secretEnv!).sort()).toEqual([
      'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL',
    ]);
    expect(fedWorker.env).toMatchObject({
      OPENAI_IDENTITY_PROVIDER_ID: 'idp_journey',
      OPENAI_SERVICE_ACCOUNT_ID: 'sa_journey',
      OPENAI_WIF_AUDIENCE: 'https://api.openai.com/v1',
    });
    expect(fedWeb.env).not.toHaveProperty('OPENAI_IDENTITY_PROVIDER_ID');
    expect(federatedBuilt.input.releaseJob?.env).not.toHaveProperty('OPENAI_IDENTITY_PROVIDER_ID');
    const fedReview = ownerAccessReview(ctx, project.id, envRecord, federatedSpec, 'staging');
    expect(fedReview.declared?.secretReaders).toEqual([
      { name: 'OPENAI_API_KEY', services: ['worker'] },
      { name: 'SESSION_SECRET', services: ['web'] },
    ]);

    // Stage 4: rollback removes dedicated identity while retained descriptor lets stale grants retire cleanly.
    const rollbackSpec = makeSpec('rollback');
    const rollbackAccess = resolveEnvironmentWorkloadAccess(rollbackSpec, 'staging', {
      importedSecrets: ['LEGACY_TOKEN'],
      secretContainerId: engineSecretId,
    });
    expect(rollbackAccess.isolationMode).toBe('shared');
    expect(rollbackAccess.dedicatedWorkloads).toEqual([]);
    const retainedDescriptor = gcpSecretScopeDescriptor({
      spec: rollbackSpec,
      gcpProjectId,
      runtimeServiceAccountEmail: runtimeEmail,
      environments: [{ name: 'staging', boundWorkloads: ['web', 'worker'], applied: {} }],
      retained: descriptor.identities,
      previous: descriptor,
    });
    expect(retainedDescriptor.identities.map((i) => i.email)).toEqual([workerEmail]);
    const rollbackBuilt = buildGcp(rollbackSpec, { importedSecrets: ['LEGACY_TOKEN'] });
    expect(rollbackBuilt.input.services.find((s) => s.logicalName === 'worker')!.runtimeServiceAccountEmail).toBe(runtimeEmail);
  });

  it('blocks federated-only service isolation on shared GCP projects and rejects colliding secret scopes before IAM preparation', async () => {
    const gcpProjectId = 'collision-gcp-project';
    const project = new ProjectRepository().create({
      name: 'collision-app',
      defaultPlatform: 'cloudrun',
      gitRemoteUrl: 'https://github.com/example/collision-app.git',
      policies: {
        cloudPreparation: {
          cloudrun: {
            provider: 'cloudrun',
            version: 'gcp-cloudrun-v2',
            preparedAt: '2026-12-01T00:00:00.000Z',
            gcpProjectId,
            deployServiceAccountEmail: `hypervibe-deploy@${gcpProjectId}.iam.gserviceaccount.com`,
            runtimeServiceAccountEmail: `hypervibe-runtime@${gcpProjectId}.iam.gserviceaccount.com`,
          },
        },
      },
    });
    const ctx = createCommandContext();

    // Federated worker-only credential on a preview sharing a GCP project must be blocked by gcpRuntimeSecretScopeBlocker.
    const federatedPreviewSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        preview: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: { workloadKind: 'web' }, worker: { workloadKind: 'worker' } },
        },
      },
      secrets: {
        OPENAI_API_KEY: {
          ownership: 'federated',
          provider: 'openai',
          environments: ['preview'],
          services: ['worker'],
          federation: {
            identityProviderId: 'idp_preview',
            serviceAccountId: 'sa_preview',
            audience: 'https://api.openai.com/v1',
          },
        },
      },
    });
    expect(gcpRuntimeSecretScopeBlocker(federatedPreviewSpec, 'preview'))
      .toContain('Dedicated service identities require a dedicated Google project');

    // Conflicting scoped secret IDs must be rejected by prepareGcpSecretScope before touching GCP IAM.
    const collidingScopeSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: { workloadKind: 'web' }, worker: { workloadKind: 'worker' } },
        },
      },
      secrets: {
        MODEL_KEY: delegatedSecret(['staging'], ['worker']),
        MODEL__KEY: delegatedSecret(['staging'], ['web']),
      },
    });
    let setupCalled = false;
    const result = await prepareGcpSecretScope(ctx, {
      project,
      spec: collidingScopeSpec,
      environmentName: 'staging',
      gcpProjectId,
      adminToken: async () => 'unused-token',
      authorization: { mode: 'preview' },
      dependencies: {
        setup: async () => {
          setupCalled = true;
          return { success: true, mode: 'preview' };
        },
      },
    });
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('same Google secret');
    expect(setupCalled).toBe(false);
  });

  it('walks AWS and Azure through shared -> scoped static secret -> federated OIDC -> rollback with exact config parity', () => {
    // --- AWS journey ---
    const awsAccount = '111122223333';
    const awsRegion = 'us-west-2';
    const awsPrefix = 'hv-journey-prod';
    const awsImage = `${awsAccount}.dkr.ecr.${awsRegion}.amazonaws.com/${awsPrefix}@sha256:${'a'.repeat(64)}`;
    const awsContext = {
      prefix: awsPrefix,
      parameterPath: '/hypervibe/env-aws/',
      environment: { id: 'env-aws', platformBindings: { aws: { imageUri: awsImage } } },
      connection: { accountId: awsAccount, region: awsRegion },
      shared: { clusterArn: `arn:aws:rds:${awsRegion}:${awsAccount}:cluster:hv-journey-shared` },
      database: { name: 'app_prod' },
    };
    const makeAwsSpec = (secrets: Record<string, unknown>) => projectSpecSchema.parse({
      version: 1,
      project: 'journey',
      environments: {
        prod: {
          hosting: { provider: 'aws', region: awsRegion },
          database: { provider: 'rds' },
          services: {
            web: { healthCheckPath: '/healthz' },
            worker: { workloadKind: 'worker', startCommand: 'node worker.js' },
          },
        },
      },
      secrets,
    });
    const renderAws = (spec: ProjectSpec, secretKeys: string[]) => buildAwsConfiguration(
      buildAwsEngineInput(spec, 'prod', awsContext as never, { secretKeys })
    );

    const awsSharedSpec = makeAwsSpec({
      SESSION_SECRET: hypervibeSecret(['prod']),
    });
    const awsSharedConfig = renderAws(awsSharedSpec, ['SESSION_SECRET', 'DATABASE_URL']);
    expect(awsWorkloadRoleArn(awsSharedSpec, 'prod', { accountId: awsAccount, prefix: awsPrefix }, 'worker', `${awsPrefix}-worker`))
      .toBe(`arn:aws:iam::${awsAccount}:role/hypervibe/app/${awsPrefix}-runtime`);

    const awsScopedSpec = makeAwsSpec({
      SESSION_SECRET: hypervibeSecret(['prod']),
      OPENAI_API_KEY: delegatedSecret(['prod'], ['worker']),
    });
    expect(awsWorkloadRoleArn(awsScopedSpec, 'prod', { accountId: awsAccount, prefix: awsPrefix }, 'worker', `${awsPrefix}-worker`))
      .toBe(`arn:aws:iam::${awsAccount}:role/hypervibe/app/${awsPrefix}-worker-rt`);
    expect(awsWorkloadRoleArn(awsScopedSpec, 'prod', { accountId: awsAccount, prefix: awsPrefix }, 'web', `${awsPrefix}-web`))
      .toBe(`arn:aws:iam::${awsAccount}:role/hypervibe/app/${awsPrefix}-runtime`);

    const awsFedSpec = makeAwsSpec({
      SESSION_SECRET: hypervibeSecret(['prod']),
      OPENAI_API_KEY: {
        ownership: 'federated',
        provider: 'openai',
        environments: ['prod'],
        services: ['worker'],
        federation: {
          identityProviderId: 'idp_aws',
          serviceAccountId: 'sa_aws',
          audience: 'https://api.openai.com/v1',
        },
      },
    });
    expect(awsWorkloadRoleArn(awsFedSpec, 'prod', { accountId: awsAccount, prefix: awsPrefix }, 'worker', `${awsPrefix}-worker`))
      .toBe(`arn:aws:iam::${awsAccount}:role/hypervibe/app/${awsPrefix}-worker-rt`);
    const awsFedConfig = renderAws(awsFedSpec, ['SESSION_SECRET', 'DATABASE_URL']);
    expect(JSON.stringify(awsFedConfig.files)).toContain('sts:GetWebIdentityToken');

    // Rollback back to shared reproduces the exact baseline OpenTofu config byte-for-byte.
    expect(renderAws(awsSharedSpec, ['SESSION_SECRET', 'DATABASE_URL'])).toEqual(awsSharedConfig);

    // --- Azure journey ---
    const azConnection = {
      tenantId: '11111111-2222-3333-4444-555555555555',
      subscriptionId: '66666666-7777-8888-9999-000000000000',
      resourceGroup: 'hv-journey',
      location: 'eastus2',
      deployPrincipalId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      clientSecret: 'client-secret-value-1',
      clientSecretExpiresAt: '2027-11-12T00:00:00Z',
    };
    const azLayout = azureEngineLayout({ id: 'proj-az', name: 'journey' }, 'prod', 'ENV-AZ', azConnection);
    const makeAzSpec = (secrets: Record<string, unknown>) => projectSpecSchema.parse({
      version: 1,
      project: 'journey',
      environments: {
        prod: {
          hosting: { provider: 'azure', engine: 'opentofu' },
          envVars: { PORT: '3000' },
          database: { provider: 'azure-postgres', version: 17 },
          services: {
            web: { public: true, healthCheckPath: '/health' },
            worker: { workloadKind: 'worker', startCommand: 'node worker.js' },
          },
        },
      },
      secrets,
    });
    const renderAz = (spec: ProjectSpec) => {
      const keys = azureEnvironmentSecretKeys(spec, 'prod', []);
      return buildAzureEnvironmentConfiguration(
        buildAzureEngineInput(spec, 'prod', { connection: azConnection as never, ...azLayout, environment: { id: 'ENV-AZ' } }, {
          secretKeys: keys.all,
          image: 'hvjourney123456.azurecr.io/app@sha256:abc',
        })
      );
    };

    const azSharedSpec = makeAzSpec({
      SESSION_SECRET: hypervibeSecret(['prod']),
    });
    const azSharedConfig = renderAz(azSharedSpec);
    expect(azureSecretServices(azSharedSpec, 'prod')).toEqual({});
    expect(azureFederatedIsolatedServices(azSharedSpec, 'prod')).toEqual([]);

    const azScopedSpec = makeAzSpec({
      SESSION_SECRET: hypervibeSecret(['prod']),
      OPENAI_API_KEY: delegatedSecret(['prod'], ['worker']),
    });
    expect(azureSecretServices(azScopedSpec, 'prod')).toEqual({ OPENAI_API_KEY: ['worker'] });
    const azScopedConfig = renderAz(azScopedSpec);
    expect(Object.entries(azScopedConfig.resources)).toContainEqual([
      expect.stringMatching(/^azurerm_user_assigned_identity\./),
      expect.objectContaining({ actionId: 'identity:service:worker' }),
    ]);

    const azFedSpec = makeAzSpec({
      SESSION_SECRET: hypervibeSecret(['prod']),
      OPENAI_API_KEY: {
        ownership: 'federated',
        provider: 'openai',
        environments: ['prod'],
        services: ['worker'],
        federation: {
          identityProviderId: 'idp_az',
          serviceAccountId: 'sa_az',
          audience: 'api://00000000-0000-4000-8000-000000000001',
        },
      },
    });
    expect(azureSecretServices(azFedSpec, 'prod')).toEqual({});
    expect(azureFederatedIsolatedServices(azFedSpec, 'prod')).toEqual(['worker']);
    const azFedConfig = renderAz(azFedSpec);
    expect(Object.entries(azFedConfig.resources)).toContainEqual([
      expect.stringMatching(/^azurerm_user_assigned_identity\./),
      expect.objectContaining({ actionId: 'identity:service:worker' }),
    ]);
    expect(JSON.stringify(azFedConfig.files)).toContain('OPENAI_IDENTITY_PROVIDER_ID');

    // Rollback reproduces exact shared Azure OpenTofu config byte-for-byte.
    expect(renderAz(azSharedSpec)).toEqual(azSharedConfig);
  });
});
