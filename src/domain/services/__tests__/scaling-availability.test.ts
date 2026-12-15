import { describe, expect, it } from 'vitest';
import { projectSpecSchema, type ProjectSpec } from '../../spec/spec.schema.js';
import { engineEnvironmentProblems } from '../infrastructure-engine-selection.js';
import { recordNewRegions, reviewRegions, setupRegion } from '../scaling-availability.service.js';
import { buildEngineInput } from '../../../application/infrastructure-engine.js';
import { buildCloudRunConfiguration } from '../../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { dedicatedDatabase } from '../../../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import { awsEngineProblems, buildAwsEngineInput } from '../../../application/infrastructure-engine-aws.js';
import { buildAwsConfiguration, buildAwsSharedConfiguration } from '../../../adapters/providers/aws/tofu/aws-engine.config.js';
import { azureEngineProblems, buildAzureEngineInput } from '../../../application/infrastructure-engine-azure.js';
import { buildAzureBuildConfiguration, buildAzureEnvironmentConfiguration } from '../../../adapters/providers/azure/tofu/azure-engine.config.js';
import { awsCostReview, azureCostReview, gcpCostReview } from '../../../application/environment-costs.js';
import { describeFixedWorkerCountChanges } from '../../../application/engine-shared.js';

function regionFixture(provider: string, region: string) {
  return (overrides: Record<string, unknown> = {}): ProjectSpec => projectSpecSchema.parse({
    version: 1, project: 'scale-demo',
    environments: { production: { production: true, hosting: { provider, region }, services: { web: {} }, ...overrides } },
  });
}

const gcpSpec = regionFixture('cloudrun', 'northamerica-northeast1');
const awsSpec = regionFixture('aws', 'ca-central-1');
const azureSpec = regionFixture('azure', 'canadacentral');

describe('setup regions', () => {
  it('does not let a new bucket choose a different Azure network for a teammate', () => {
    const existing = azureSpec({ hosting: { provider: 'azure' } });
    const spec = structuredClone(existing);
    spec.environments.staging = azureSpec({ hosting: { provider: 'azure' },
      storage: { uploads: { type: 'bucket', provider: 'azureblob', region: 'canadaeast', injectInto: ['web'] } } }).environments.production!;
    recordNewRegions(spec, existing, new Set());
    expect(spec.environments.staging.hosting.region).toBeUndefined();
  });

  it('honors shared Azure placement in either order and leaves existing apps alone', () => {
    for (const reversed of [false, true]) {
      const spec = azureSpec({ hosting: { provider: 'azure' } });
      const staging = azureSpec({ hosting: { provider: 'azure', allowedRegions: ['swedencentral'] } }).environments.production!;
      spec.environments = reversed ? { staging, ...spec.environments } : { ...spec.environments, staging };
      recordNewRegions(spec, undefined, new Set());
      expect(spec.environments.production!.hosting.region).toBe('swedencentral');
    }
    const spec = gcpSpec({ hosting: { provider: 'cloudrun', allowedRegions: ['northamerica-northeast1'] } });
    recordNewRegions(spec, undefined, new Set(['production']));
    expect(spec.environments.production!.hosting.region).toBeUndefined();
    recordNewRegions(spec, structuredClone(spec), new Set());
    expect(spec.environments.production!.hosting.region).toBeUndefined();
  });

  it('uses geographic hints only when the destination is unspecified', () => {
    const europe = gcpSpec({ hosting: { provider: 'cloudrun', region: 'europe-west1' } });
    expect(setupRegion('aws', europe)).toBe('eu-west-1');
    expect(setupRegion('azure', europe)).toBe('westeurope');
    expect(setupRegion('aws', gcpSpec({ hosting: { provider: 'cloudrun', region: 'us-central1' } }))).toBe('us-east-1');
    expect(setupRegion('aws')).toBe('us-east-1');
    // East US 2 refused a new subscription the default database size in live attempts.
    expect(setupRegion('azure')).toBe('westus2');
    for (const region of ['us-east-1', 'us-west-2']) {
      expect(setupRegion('azure', awsSpec({ hosting: { provider: 'aws', region } }))).toBe('westus2');
    }
  });

  it('keeps the AWS account default for a mix of explicitly regional workloads', () => {
    const spec = awsSpec({ hosting: { provider: 'aws', region: 'us-east-1' } });
    spec.environments.europe = awsSpec({ hosting: { provider: 'aws', region: 'eu-west-1' } }).environments.production!;
    expect(setupRegion('aws', spec)).toBe('us-east-1');
    spec.environments.production!.hosting.region = 'eu-central-1';
    expect(['eu-west-1', 'eu-central-1']).toContain(setupRegion('aws', spec));
    spec.environments.implicit = awsSpec({ hosting: { provider: 'aws' } }).environments.production!;
    expect(setupRegion('aws', spec)).toMatchObject({ blocked: expect.stringContaining('hosting.region') });
  });

  it('respects the common allowed default without forcing explicit AWS workloads into it', () => {
    const spec = awsSpec({ hosting: { provider: 'aws', allowedRegions: ['us-west-1'] } });
    spec.environments.other = awsSpec().environments.production!;
    expect(setupRegion('aws', spec)).toBe('us-west-1');
    const azure = azureSpec({ hosting: { provider: 'azure', allowedRegions: ['swedencentral'] } });
    expect(setupRegion('azure', azure)).toBe('swedencentral');
    azure.environments.other = azureSpec().environments.production!;
    expect(setupRegion('azure', azure)).toMatchObject({ blocked: expect.stringContaining('allowedRegions') });
  });
});

describe('spec schema validation for scaling and residency', () => {
  it('accepts valid minInstances, maxInstances, concurrency, allowedRegions, and regional DB availability', () => {
    const parsed = gcpSpec({
      hosting: {
        provider: 'cloudrun',
        region: 'northamerica-northeast1',
        allowedRegions: ['northamerica-northeast1', 'northamerica-northeast2'],
      },
      services: {
        web: { minInstances: 2, maxInstances: 20, concurrency: 50 },
        worker: { workloadKind: 'worker', mode: 'continuous', minInstances: 2 },
      },
      database: {
        provider: 'cloudsql',
        version: 16,
        size: 'small',
        resilience: { availability: 'regional' },
      },
    });
    expect(parsed.environments.production!.services.web).toMatchObject({ minInstances: 2, maxInstances: 20, concurrency: 50 });
    expect(parsed.environments.production!.hosting.allowedRegions).toEqual(['northamerica-northeast1', 'northamerica-northeast2']);
  });

  it('rejects contradictory service scaling bounds and invalid workload combinations', () => {
    expect(() => gcpSpec({ services: { web: { minInstances: 5, maxInstances: 2 } } })).toThrow(/minInstances/i);
    expect(() => gcpSpec({ services: { web: { alwaysOn: false, minInstances: 2 } } })).toThrow(/alwaysOn/i);
    expect(() => gcpSpec({ services: { web: { alwaysOn: true, minInstances: 0 } } })).toThrow(/alwaysOn/i);
    expect(() => gcpSpec({ services: { worker: { workloadKind: 'worker', workerPaused: true, minInstances: 1 } } })).toThrow(/workerPaused/i);
    expect(() => gcpSpec({ services: { worker: { workloadKind: 'worker', mode: 'on-demand', minInstances: 1 } } })).toThrow(/on-demand/i);
    expect(() => gcpSpec({ services: { worker: { workloadKind: 'worker', mode: 'continuous', minInstances: 0 } } })).toThrow(/continuous workers/i);
    expect(() => gcpSpec({ services: { worker: { workloadKind: 'worker', concurrency: 10 } } })).toThrow(/concurrency/i);
    expect(() => gcpSpec({ services: { nightly: { workloadKind: 'cron', cronSchedule: '0 0 * * *', startCommand: 'npm run job', maxInstances: 2 } } })).toThrow(/cron/i);
  });

  it('rejects scaling and residency controls on Railway and only reserves DATABASE_READ_URL when replicas exist', () => {
    expect(() => projectSpecSchema.parse({
      version: 1,
      project: 'rail',
      environments: { prod: { hosting: { provider: 'railway' }, services: { web: { minInstances: 1 } } } },
    })).toThrow(/Google Cloud, AWS and Azure/i);
    expect(() => projectSpecSchema.parse({
      version: 1,
      project: 'rail',
      environments: { prod: { hosting: { provider: 'railway', allowedRegions: ['us-west1'] }, services: { web: {} } } },
    })).toThrow(/Google Cloud, AWS or Azure/i);

    expect(() => gcpSpec({
      envVars: { DATABASE_READ_URL: 'postgres://readonly.example/app' },
      database: { provider: 'cloudsql', resilience: { availability: 'regional' } },
    })).not.toThrow();
    expect(() => gcpSpec({
      envVars: { DATABASE_READ_URL: 'postgres://readonly.example/app' },
      database: { provider: 'cloudsql', resilience: { replicas: { dr: { region: 'northamerica-northeast2' } } } },
    })).toThrow(/DATABASE_READ_URL/i);
  });

  it('refuses to silently place a cache in a different region while allowing separately placed Google buckets', () => {
    const spec = gcpSpec({ cache: { provider: 'memorystore', region: 'northamerica-northeast2', version: '7.2' },
      storage: { images: { provider: 'gcs', type: 'bucket', region: 'northamerica-northeast2', injectInto: ['web'] } } });
    const env = spec.environments.production!;
    expect(reviewRegions(env, env.hosting.region!).warnings).toEqual([expect.stringMatching(/cache.*northamerica-northeast2.*northamerica-northeast1/i)]);
    env.cache!.region = 'northamerica-northeast1';
    expect(reviewRegions(env, env.hosting.region!).warnings).toEqual([]);
  });

  it('enforces hosting.allowedRegions on primary region, storage, and resolved connection-default region', () => {
    expect(() => gcpSpec({
      hosting: { provider: 'cloudrun', region: 'us-central1', allowedRegions: ['northamerica-northeast1', 'northamerica-northeast2'] },
    })).toThrow(/allowedRegions/i);

    expect(() => gcpSpec({
      hosting: { provider: 'cloudrun', region: 'northamerica-northeast1', allowedRegions: ['northamerica-northeast1'] },
      storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: ['web'] } },
    })).toThrow(/allowedRegions/i);

    const omittedRegion = awsSpec({ hosting: { provider: 'aws', allowedRegions: ['ca-central-1'] } });
    expect(reviewRegions(omittedRegion.environments.production!, 'us-east-1').blocked.join(' ')).toMatch(/us-east-1.*allowedRegions/i);
    expect(reviewRegions(omittedRegion.environments.production!, 'ca-central-1').blocked).toEqual([]);
  });
});

describe('cross-cloud engine validation for scaling and regional DB HA', () => {
  it('allows regional DB HA on dedicated GCP, AWS, and Azure (GP/MO) databases and refuses unsupported combinations', () => {
    const gcp = gcpSpec({
      database: { provider: 'cloudsql', version: 16, size: 'small', resilience: { availability: 'regional' } },
    });
    expect(engineEnvironmentProblems(gcp, 'production')).toEqual([]);

    const gcpReplicas = gcpSpec({
      database: { provider: 'cloudsql', version: 16, size: 'small', resilience: { replicas: { dr: { region: 'northamerica-northeast2' } } } },
    });
    expect(engineEnvironmentProblems(gcpReplicas, 'production').join(' ')).toMatch(/replicas/i);

    const gcpShared = gcpSpec({
      database: { provider: 'cloudsql', placement: 'app', resilience: { availability: 'regional' } },
    });
    expect(engineEnvironmentProblems(gcpShared, 'production').join(' ')).toMatch(/shared/i);

    const gcpFractionalConcurrency = gcpSpec({
      services: { web: { cpu: '0.5', concurrency: 10 } },
    });
    expect(engineEnvironmentProblems(gcpFractionalConcurrency, 'production').join(' ')).toMatch(/1 vCPU/i);

    const awsDedicated = awsSpec({
      database: { provider: 'rds', placement: 'dedicated', version: 16, resilience: { availability: 'regional' } },
    });
    expect(awsEngineProblems(awsDedicated, 'production')).toEqual([]);

    const awsScaleToZero = awsSpec({ services: { web: { minInstances: 0, concurrency: 20 } } });
    const awsIssues = awsEngineProblems(awsScaleToZero, 'production').join(' ');
    expect(awsIssues).toMatch(/minInstances/i);
    expect(awsIssues).toMatch(/concurrency/i);

    const azureBurstableHa = azureSpec({
      database: { provider: 'azure-postgres', placement: 'dedicated', version: 16, resilience: { availability: 'regional' } },
    });
    expect(azureEngineProblems(azureBurstableHa, 'production').join(' ')).toMatch(/burstable|GP_|MO_/i);

    const azureGpHa = azureSpec({
      database: {
        provider: 'azure-postgres',
        placement: 'dedicated',
        version: 16,
        server: { skuName: 'GP_Standard_D2ds_v4' },
        resilience: { availability: 'regional' },
      },
    });
    expect(azureEngineProblems(azureGpHa, 'production')).toEqual([]);

    const azureInvalidScaling = azureSpec({
      services: {
        web: { maxInstances: 301 },
        worker: { workloadKind: 'worker', mode: 'continuous', maxInstances: 4 },
      },
    });
    const azureScalingIssues = azureEngineProblems(azureInvalidScaling, 'production').join(' ');
    expect(azureScalingIssues).toMatch(/300 replicas/i);
    expect(azureScalingIssues).toMatch(/continuous Azure Container Apps workers/i);
  });
});

describe('OpenTofu configuration generation across GCP, AWS, and Azure', () => {
  it('wires GCP Cloud Run scaling, concurrency, queue worker parallelism, regional Cloud SQL HA, and backup location', () => {
    const spec = gcpSpec({
      services: {
        web: { minInstances: 2, maxInstances: 12, concurrency: 40 },
        worker: { workloadKind: 'worker', mode: 'continuous', minInstances: 3 },
        qworker: { workloadKind: 'worker', mode: 'on-demand', maxInstances: 4 },
      },
      database: {
        provider: 'cloudsql',
        version: 16,
        size: 'small',
        automatedBackups: true,
        resilience: { availability: 'regional' },
      },
    });
    const input = buildEngineInput(spec, 'production', {
      gcpProjectId: 'demo-proj',
      region: 'northamerica-northeast1',
      runtimeServiceAccountEmail: 'hv-runtime@demo-proj.iam.gserviceaccount.com',
      resourceNameFor: (name) => `scale-demo-${name}`,
      databaseWired: false,
      cacheWired: false,
      s3WiredStorage: [],
      importedSecrets: [],
    });
    const config = buildCloudRunConfiguration({
      ...input,
      environmentId: 'env-1',
      runtimeServiceAccountEmail: 'hv-runtime@demo-proj.iam.gserviceaccount.com',
    });
    const cloudrun = config.files['cloudrun.tf.json'] as {
      resource: {
        google_cloud_run_v2_service: Record<string, { template: [{ max_instance_request_concurrency?: number; scaling?: [{ min_instance_count?: number; max_instance_count?: number }] }] }>;
      };
    };
    const workerpools = config.files['workerpools.tf.json'] as {
      resource: { google_cloud_run_v2_worker_pool: Record<string, { scaling: [{ manual_instance_count: number }] }> };
    };
    const cloudtasks = config.files['cloudtasks.tf.json'] as {
      resource: { google_cloud_tasks_queue: Record<string, { rate_limits: [{ max_concurrent_dispatches: number }] }> };
    };
    expect(cloudrun.resource.google_cloud_run_v2_service.web.template[0].max_instance_request_concurrency).toBe(40);
    expect(cloudrun.resource.google_cloud_run_v2_service.web.template[0].scaling).toEqual([{ min_instance_count: 2, max_instance_count: 12 }]);
    expect(workerpools.resource.google_cloud_run_v2_worker_pool.worker.scaling[0].manual_instance_count).toBe(3);
    expect(cloudtasks.resource.google_cloud_tasks_queue.qworker_wake.rate_limits[0].max_concurrent_dispatches).toBe(4);

    const db = dedicatedDatabase({
      projectId: 'demo-proj',
      region: 'northamerica-northeast1',
      environmentId: 'env-1',
      database: {
        instanceName: 'hv-prod-db-123456',
        databaseName: 'app',
        tier: 'db-custom-1-3840',
        automatedBackups: true,
        availability: 'regional',
        backupLocation: 'northamerica-northeast1',
        wireServices: true,
      },
    });
    const instances = db.resource.google_sql_database_instance as Record<string, Record<string, unknown>>;
    expect((instances.db.settings as Array<{ availability_type: string; backup_configuration: Array<{ location?: string }> }>)[0]).toMatchObject({
      availability_type: 'REGIONAL',
      backup_configuration: [expect.objectContaining({ location: 'northamerica-northeast1' })],
    });
    expect((instances.db.lifecycle as Array<{ ignore_changes: string[] }>)[0].ignore_changes).not.toContain('settings[0].availability_type');
  });

  it('wires AWS ECS scaling bounds and Aurora regional multi-AZ standby (including regional -> zonal downgrade mapping)', () => {
    const spec = awsSpec({
      services: {
        web: { minInstances: 2, maxInstances: 8 },
        worker: { workloadKind: 'worker', mode: 'continuous', minInstances: 2 },
      },
      database: {
        provider: 'rds',
        placement: 'dedicated',
        version: 16,
        resilience: { availability: 'regional' },
      },
    });
    const engineInput = buildAwsEngineInput(spec, 'production', {
      connection: { accountId: '123456789012', region: 'ca-central-1' },
      prefix: 'hv-scale-prod',
      parameterPath: '/hypervibe/env-1/',
      environment: { id: 'env-1', platformBindings: {} } as never,
      shared: { placement: 'dedicated', prefix: 'hv-db-env1', state: { provider: 'aws', projectId: 'p1', environmentId: 'env-1', partition: 'project-shared' }, clusterIdentifier: 'hv-db-env1-postgres', clusterArn: 'arn:aws:rds:ca-central-1:123456789012:cluster:hv-db-env1-postgres' },
      database: { name: 'app_prod', owner: 'app_prod_owner', waker: 'app_prod_waker' },
    }, { secretKeys: [], image: '123456789012.dkr.ecr.ca-central-1.amazonaws.com/hv-scale-prod:abc' });
    const awsConfig = buildAwsConfiguration(engineInput);
    const tasks = awsConfig.files['tasks.tf.json'] as {
      resource: {
        aws_ecs_express_gateway_service: { web: { scaling_target: [{ min_task_count: number; max_task_count: number }] } };
        aws_ecs_service: { worker: { desired_count: number } };
      };
    };
    expect(tasks.resource.aws_ecs_express_gateway_service.web.scaling_target[0]).toMatchObject({ min_task_count: 2, max_task_count: 8 });
    expect(tasks.resource.aws_ecs_service.worker.desired_count).toBe(2);

    const sharedDb = buildAwsSharedConfiguration({
      placement: 'dedicated',
      accountId: '123456789012',
      region: 'ca-central-1',
      prefix: 'hv-db-env1',
      environmentId: 'env-1',
      database: { engineVersion: '16.6', minCapacity: 0.5, maxCapacity: 4, availability: 'regional' },
    });
    const dbFile = sharedDb.files['database.tf.json'] as { resource: { aws_rds_cluster_instance: Record<string, { identifier: string }> } };
    expect(dbFile.resource.aws_rds_cluster_instance.postgres_standby.identifier).toBe('hv-db-env1-postgres-2');
    expect(sharedDb.resources['aws_rds_cluster_instance.postgres_standby']).toMatchObject({ actionId: 'database:cluster', billable: true });

    const downgradedDb = buildAwsSharedConfiguration({
      placement: 'dedicated',
      accountId: '123456789012',
      region: 'ca-central-1',
      prefix: 'hv-db-env1',
      environmentId: 'env-1',
      database: { engineVersion: '16.6', minCapacity: 0.5, maxCapacity: 4, availability: 'zonal' },
    });
    expect(downgradedDb.resources['aws_rds_cluster_instance.postgres_standby']).toMatchObject({ actionId: 'database:cluster' });
  });

  it('wires Azure Container Apps scaling/concurrency and ZoneRedundant dedicated PostgreSQL HA', () => {
    const spec = azureSpec({
      services: {
        web: { minInstances: 2, maxInstances: 10, concurrency: 25 },
        worker: { workloadKind: 'worker', mode: 'continuous', minInstances: 2 },
      },
      database: {
        provider: 'azure-postgres',
        placement: 'dedicated',
        version: 16,
        server: { skuName: 'GP_Standard_D2ds_v4' },
        resilience: { availability: 'regional' },
      },
    });
    const azInput = buildAzureEngineInput(spec, 'production', {
      connection: {
        tenantId: '11111111-1111-1111-1111-111111111111',
        subscriptionId: '22222222-2222-2222-2222-222222222222',
        resourceGroup: 'hv-scale-demo',
        location: 'canadacentral',
        deployPrincipalId: '33333333-3333-3333-3333-333333333333',
      } as never,
      prefix: 'hv-scale-prod',
      environment: { id: '44444444-4444-4444-4444-444444444444', platformBindings: {} },
      shared: {
        label: 'testing',
        prefix: 'hv-scale-shared',
        registryId: '/subscriptions/22222222-2222-2222-2222-222222222222/resourceGroups/hv-scale-demo/providers/Microsoft.ContainerRegistry/registries/hvscaleshared123',
        registryLoginServer: 'hvscaleshared123.azurecr.io',
        appsEnvironmentId: '/subscriptions/22222222-2222-2222-2222-222222222222/resourceGroups/hv-scale-demo/providers/Microsoft.App/managedEnvironments/hv-scale-shared-apps',
        networkId: '/subscriptions/22222222-2222-2222-2222-222222222222/resourceGroups/hv-scale-demo/providers/Microsoft.Network/virtualNetworks/hv-scale-shared-net',
        serverId: '/subscriptions/22222222-2222-2222-2222-222222222222/resourceGroups/hv-scale-demo/providers/Microsoft.DBforPostgreSQL/flexibleServers/hv-scale-shared-123',
        serverName: 'hv-scale-shared-123',
        databaseHost: 'hv-scale-shared-123.postgres.database.azure.com',
        state: { provider: 'azure', projectId: 'p1', environmentId: 'shared-testing', partition: 'project-shared' },
      },
      vault: { name: 'hv-scale-123', id: '/subscriptions/22222222-2222-2222-2222-222222222222/resourceGroups/hv-scale-demo/providers/Microsoft.KeyVault/vaults/hv-scale-123', uri: 'https://hv-scale-123.vault.azure.net/' },
    }, { secretKeys: [], image: 'hvscaleshared123.azurecr.io/app:v1' });
    const azConfig = buildAzureEnvironmentConfiguration(azInput);
    const apps = azConfig.files['apps.tf.json'] as {
      resource: {
        azurerm_container_app: {
          web: { template: [{ min_replicas: number; max_replicas: number; http_scale_rule?: [{ name: string; concurrent_requests: string }] }] };
          worker: { template: [{ min_replicas: number; max_replicas: number }] };
        };
      };
    };
    expect(apps.resource.azurerm_container_app.web.template[0]).toMatchObject({
      min_replicas: 2,
      max_replicas: 10,
      http_scale_rule: [{ name: 'http-concurrency', concurrent_requests: '25' }],
    });
    expect(apps.resource.azurerm_container_app.worker.template[0]).toMatchObject({ min_replicas: 2, max_replicas: 2 });
    const azBuildConfig = buildAzureBuildConfiguration(azInput);
    const db = azBuildConfig.files['database.tf.json'] as {
      resource: { azurerm_postgresql_flexible_server: { postgres: { high_availability?: [{ mode: string }]; lifecycle: [{ ignore_changes: string[] }] } } };
    };
    expect(db.resource.azurerm_postgresql_flexible_server.postgres.high_availability).toEqual([{ mode: 'ZoneRedundant' }]);
    expect(db.resource.azurerm_postgresql_flexible_server.postgres.lifecycle[0].ignore_changes).toContain('high_availability[0].standby_availability_zone');
    expect(azBuildConfig.resources['azurerm_postgresql_flexible_server.postgres'].costAttributes).toContain('high_availability.*.mode');

    const azZonalBuild = buildAzureBuildConfiguration({ ...azInput, dedicatedDatabase: { ...azInput.dedicatedDatabase!, availability: 'zonal' } });
    expect(azZonalBuild.resources['azurerm_postgresql_flexible_server.postgres'].costAttributes).toContain('high_availability.*.mode');
  });
});

describe('cost review and worker approval text', () => {
  it('reflects warm minInstances (published idle memory rate) and regional DB standby in cost reviews', () => {
    const gcp = gcpSpec({
      hosting: { provider: 'cloudrun', region: 'us-central1' },
      services: {
        web: { minInstances: 1, cpu: '1', memory: '4Gi' },
        api: { alwaysOn: true, minInstances: 2 },
      },
      database: { provider: 'cloudsql', size: 'small', resilience: { availability: 'regional' } },
    });
    const gcpCosts = gcpCostReview(gcp.environments.production!);
    const warmWebLine = gcpCosts.items.find((line) => line.item.includes('Web service web'));
    const alwaysOnApiLine = gcpCosts.items.find((line) => line.item.includes('Web service api'));
    const dbLine = gcpCosts.items.find((line) => line.item.includes('Cloud SQL Postgres'));
    expect(warmWebLine?.fixedMonthlyUsd).toBe(33); // 1 vCPU + 4 GiB idle = $32.85/mo rounded
    expect(alwaysOnApiLine?.fixedMonthlyUsd).toBeGreaterThan(80);
    expect(dbLine?.fixedMonthlyUsd).toBe(100);

    const aws = awsSpec({
      hosting: { provider: 'aws', region: 'us-east-1' },
      services: { web: { minInstances: 3, maxInstances: 10 } },
      database: { provider: 'rds', placement: 'dedicated', resilience: { availability: 'regional' } },
    });
    const awsCosts = awsCostReview(aws.environments.production!, 'production', aws);
    expect(awsCosts.items.find((line) => line.item.includes('Fargate'))?.fixedMonthlyUsd).toBe(45);
    expect(awsCosts.items.find((line) => line.item.includes('Aurora'))?.item).toMatch(/regional|multi-AZ/i);

    const az = azureSpec({
      hosting: { provider: 'azure', region: 'eastus2' },
      services: { web: { minInstances: 2 } },
      database: { provider: 'azure-postgres', placement: 'dedicated', server: { skuName: 'GP_Standard_D2ds_v4' }, resilience: { availability: 'regional' } },
    });
    const azCosts = azureCostReview(az.environments.production!, 'production', az);
    expect(azCosts.items.find((line) => line.item.includes('Container App'))?.item).toMatch(/min 2/i);
    expect(azCosts.items.find((line) => line.item.includes('Private Postgres'))?.item).toMatch(/ZoneRedundant HA/i);
  });

  it('does not promise a fixed instance count for a queue worker in approval text', () => {
    const spec = gcpSpec({ services: { worker: { workloadKind: 'worker', mode: 'on-demand' } } });
    const field = 'google_cloud_run_v2_worker_pool.scaling.0.manual_instance_count';
    const actions = [{ id: 'service:worker', type: 'update' as const, verified: true,
      resource: { kind: 'service' as const, name: 'worker', provider: 'cloudrun' },
      reason: 'Update the worker.', diff: [{ field }] }];
    describeFixedWorkerCountChanges(actions, spec.environments.production!, field);
    expect(actions[0].reason).toBe('Update the worker.');
  });

  it('reports accurate worker count in approval text', () => {
    const spec = gcpSpec({
      services: { worker: { workloadKind: 'worker', mode: 'continuous', minInstances: 5 } },
      database: { provider: 'cloudsql', size: 'small', automatedBackups: true },
    });
    const actions = [{
      id: 'service:worker',
      type: 'update' as const,
      verified: true,
      resource: { kind: 'service' as const, name: 'worker', provider: 'cloudrun' },
      reason: 'OpenTofu will update google_cloud_run_v2_worker_pool.worker.',
      diff: [{ field: 'google_cloud_run_v2_worker_pool.scaling.0.manual_instance_count' }],
    }];
    describeFixedWorkerCountChanges(actions, spec.environments.production!, 'google_cloud_run_v2_worker_pool.scaling.0.manual_instance_count');
    expect(actions[0].reason).toContain('run 5 instances of this worker');
  });
});
