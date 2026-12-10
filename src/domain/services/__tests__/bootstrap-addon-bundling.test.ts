import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import * as cloudPrepare from '../cloud-prepare.js';
import {
  buildGcpBootstrapConfiguration,
  buildGcpPreparationConfiguration,
  composeGcpProjectConfiguration,
} from '../../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { renderPlanReportHtml } from '../../../presentation/plan-report-html.js';
import { makePlanReport } from '../../plan/plan-report.js';

describe('bootstrap add-on permission bundling across clouds (#1211)', () => {
  it('derives only spec-declared GCP add-on permissions and withholds undeclared capabilities', () => {
    const helper = (cloudPrepare as unknown as {
      declaredGcpBootstrapAddons?: (spec: unknown, environmentName?: string, environmentProjectId?: string) => Array<{
        id: string;
        label: string;
        apis: string[];
        deployRoles: string[];
        runtimeRoles: string[];
        runtimeSelfRoles: string[];
      }>;
    }).declaredGcpBootstrapAddons;

    expect(typeof helper).toBe('function');

    const baseOnlySpec = projectSpecSchema.parse({
      version: 1,
      project: 'simple-app',
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: { workloadKind: 'web' } },
        },
      },
    });
    expect(helper!(baseOnlySpec, 'production')).toEqual([]);

    const fullSpec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'northamerica-northeast2' },
          services: {
            web: { workloadKind: 'web' },
            worker: { workloadKind: 'worker', mode: 'on-demand' },
          },
          storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'northamerica-northeast2', access: 's3', injectInto: ['web'] } },
          queues: { jobs: {} },
          cache: { provider: 'memorystore' },
          spendWarning: { monthlyAmount: 50, ownerEmail: 'ops@example.com' },
        },
      },
    });

    const addons = helper!(fullSpec, 'staging');
    const ids = addons.map((a) => a.id);
    expect(ids).toEqual(expect.arrayContaining(['storage', 'storage-s3', 'queues', 'cache', 'worker-queue', 'budgets']));
    expect(ids).not.toContain('workers'); // no SQL onDemand worker declared

    const config = (buildGcpBootstrapConfiguration as unknown as (input: Record<string, unknown>) => {
      files: Record<string, { resource?: Record<string, Record<string, Record<string, unknown>>> }>;
      resources: Record<string, { name: string }>;
    })({
      projectId: 'hls-staging-12345',
      displayName: 'HLS Staging',
      billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC',
      deployServiceAccountEmail: 'hypervibe-deploy@hls-staging-12345.iam.gserviceaccount.com',
      runtimeServiceAccountEmail: 'hypervibe-runtime@hls-staging-12345.iam.gserviceaccount.com',
      region: 'northamerica-northeast2',
      addons,
    });

    const setupResources = config.files['project-setup.tf.json']?.resource ?? {};
    const enabledApis = Object.values(setupResources.google_project_service ?? {}).map((r) => r.service);
    expect(enabledApis).toEqual(expect.arrayContaining([
      'storage.googleapis.com',
      'pubsub.googleapis.com',
      'redis.googleapis.com',
      'cloudtasks.googleapis.com',
      'billingbudgets.googleapis.com',
    ]));
    expect(enabledApis).not.toContain('workflows.googleapis.com');

    const iamGrants = Object.values(setupResources.google_project_iam_member ?? {}).map((r) => `${r.member}:${r.role}`);
    expect(iamGrants).toContain('serviceAccount:hypervibe-deploy@hls-staging-12345.iam.gserviceaccount.com:roles/storage.admin');
    expect(iamGrants).toContain('serviceAccount:hypervibe-runtime@hls-staging-12345.iam.gserviceaccount.com:roles/storage.objectUser');
    expect(iamGrants).toContain('serviceAccount:hypervibe-deploy@hls-staging-12345.iam.gserviceaccount.com:roles/storage.hmacKeyAdmin');
    expect(iamGrants).toContain('serviceAccount:hypervibe-deploy@hls-staging-12345.iam.gserviceaccount.com:roles/pubsub.editor');
    expect(iamGrants).toContain('serviceAccount:hypervibe-deploy@hls-staging-12345.iam.gserviceaccount.com:roles/redis.admin');
    expect(iamGrants).toContain('serviceAccount:hypervibe-deploy@hls-staging-12345.iam.gserviceaccount.com:roles/cloudtasks.queueAdmin');
    expect(setupResources.google_project_iam_custom_role?.environment_budgets).toBeDefined();
  });

  it('renders base setup vs. declared capability permission breakdown in the review HTML', () => {
    const report = makePlanReport({
      planId: 'setup-11111111-1111-4111-8111-111111111111',
      project: 'hls',
      scope: 'Google Cloud project setup',
      target: 'hls-staging-12345',
      actions: [],
      bootstrapCapabilityAccess: [
        'Base setup (Cloud Run + Cloud SQL): APIs run.googleapis.com; deploy roles roles/run.admin',
        'Declared capability — Cloud Storage buckets (storage): APIs storage.googleapis.com; deploy roles roles/storage.admin; runtime roles roles/storage.objectUser',
      ],
    } as Parameters<typeof makePlanReport>[0]);
    const html = renderPlanReportHtml(report);
    expect(html).toContain('Permissions by capability');
    expect(html).toContain('Base setup (Cloud Run + Cloud SQL)');
    expect(html).toContain('Declared capability — Cloud Storage buckets (storage)');
  });

  it('merges bundled bootstrap cleanly with subsequent overlapping contributions and enforces strict provider/env filtering', () => {
    const fullSpec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'northamerica-northeast2' },
          services: { web: { workloadKind: 'web' } },
          storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'northamerica-northeast2', injectInto: ['web'] } },
          cache: { provider: 'memorystore' },
        },
        other: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: { workloadKind: 'web' } },
          storage: { external: { provider: 'r2', type: 'bucket', region: 'auto', injectInto: ['web'] } },
        },
      },
    });

    // Unknown environment returns [] (never falls through to unrelated environments).
    expect(cloudPrepare.declaredGcpBootstrapAddons(fullSpec, 'nonexistent')).toEqual([]);
    // Non-GCS storage provider (r2) does not grant GCS IAM roles when isolated to its own project.
    const r2OnlySpec = projectSpecSchema.parse({
      version: 1,
      project: 'r2-app',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: { workloadKind: 'web' } },
          storage: { files: { provider: 'r2', type: 'bucket', region: 'auto', injectInto: ['web'] } },
        },
      },
    });
    expect(cloudPrepare.declaredGcpBootstrapAddons(r2OnlySpec, 'staging')).toEqual([]);

    const addons = cloudPrepare.declaredGcpBootstrapAddons(fullSpec, 'staging');
    const bootstrap = buildGcpBootstrapConfiguration({
      projectId: 'hls-staging-12345',
      displayName: 'HLS Staging',
      billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC',
      deployServiceAccountEmail: 'hypervibe-deploy@hls-staging-12345.iam.gserviceaccount.com',
      runtimeServiceAccountEmail: 'hypervibe-runtime@hls-staging-12345.iam.gserviceaccount.com',
      region: 'northamerica-northeast2',
      addons,
    });
    const overlappingFrontend = buildGcpPreparationConfiguration({
      gcpProjectId: 'hls-staging-12345',
      deployServiceAccountEmail: 'hypervibe-deploy@hls-staging-12345.iam.gserviceaccount.com',
      runtimeServiceAccountEmail: 'hypervibe-runtime@hls-staging-12345.iam.gserviceaccount.com',
      enableApis: ['compute.googleapis.com'],
      grantRoles: ['roles/storage.admin'],
      runtimeGrantRoles: ['roles/storage.objectUser'],
      runtimeServiceAccountGrantRoles: [],
    });
    expect(() => composeGcpProjectConfiguration({ bootstrap, 'prepare-https-frontend': overlappingFrontend })).not.toThrow();
  });
});
