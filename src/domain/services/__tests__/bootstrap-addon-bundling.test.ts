import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import { declaredGcpBootstrapAddons, gcpBootstrapCapabilitySummaryLines } from '../cloud-prepare.js';
import {
  buildGcpAddonContribution,
  buildGcpBootstrapConfiguration,
  buildGcpPreparationConfiguration,
  composeGcpProjectConfiguration,
} from '../../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { renderPlanReportHtml } from '../../../presentation/plan-report-html.js';
import { makePlanReport } from '../../plan/plan-report.js';

describe('bootstrap add-on permission bundling (#1211)', () => {
  it('derives only target-environment GCP add-ons as independent canonical contributions and keeps bootstrap base-only', () => {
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
    expect(declaredGcpBootstrapAddons(baseOnlySpec, 'production')).toEqual([]);

    const multiEnvSpec = projectSpecSchema.parse({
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
        },
        production: {
          hosting: { provider: 'cloudrun', region: 'northamerica-northeast2' },
          services: { web: { workloadKind: 'web' } },
          cache: { provider: 'memorystore' },
          spendWarning: { monthlyAmount: 50, ownerEmail: 'ops@example.com' },
        },
      },
    });

    // Launching staging does NOT pull in production's cache or spendWarning.
    const stagingAddons = declaredGcpBootstrapAddons(multiEnvSpec, 'staging');
    expect(stagingAddons.map((a) => a.id)).toEqual(['storage', 'storage-s3', 'queues', 'worker-queue']);
    expect(stagingAddons.map((a) => a.contributionId)).toEqual([
      'prepare-gcs-lifecycle',
      'prepare-gcs-s3',
      'prepare-queues',
      'prepare-worker-queue',
    ]);

    const prodAddons = declaredGcpBootstrapAddons(multiEnvSpec, 'production');
    expect(prodAddons.map((a) => a.id)).toEqual(['cache', 'budgets']);
    expect(prodAddons.map((a) => a.contributionId)).toEqual(['prepare-memorystore-lifecycle', 'prepare-budgets']);

    const projectId = 'hls-staging-12345';
    const deployServiceAccountEmail = `hypervibe-deploy@${projectId}.iam.gserviceaccount.com`;
    const runtimeServiceAccountEmail = `hypervibe-runtime@${projectId}.iam.gserviceaccount.com`;

    const bootstrap = buildGcpBootstrapConfiguration({
      projectId,
      displayName: 'HLS Staging',
      billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC',
      deployServiceAccountEmail,
      runtimeServiceAccountEmail,
      region: 'northamerica-northeast2',
    });
    const extraContributions = Object.fromEntries(
      [...stagingAddons, ...prodAddons].map((addon) => {
        const built = buildGcpAddonContribution(addon, { projectId, deployServiceAccountEmail, runtimeServiceAccountEmail });
        return [built.id, built.configuration];
      })
    );

    // Bootstrap itself stays base-only (no Pub/Sub grants inside bootstrap), so prepare-queues can be removed independently later.
    const bootstrapResources = (bootstrap.files['project-setup.tf.json'] as { resource: Record<string, Record<string, Record<string, unknown>>> }).resource;
    const bootstrapRoles = Object.values(bootstrapResources.google_project_iam_member ?? {}).map((r) => r.role);
    expect(bootstrapRoles).not.toContain('roles/pubsub.editor');

    const composed = composeGcpProjectConfiguration({ bootstrap, ...extraContributions }, 'bootstrap');
    const setupResources = (composed.files['project-setup.tf.json'] as { resource: Record<string, Record<string, Record<string, unknown>>> }).resource;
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
    expect(iamGrants).toContain(`serviceAccount:${deployServiceAccountEmail}:roles/storage.admin`);
    expect(iamGrants).toContain(`serviceAccount:${runtimeServiceAccountEmail}:roles/storage.objectUser`);
    expect(iamGrants).toContain(`serviceAccount:${deployServiceAccountEmail}:roles/storage.hmacKeyAdmin`);
    expect(iamGrants).toContain(`serviceAccount:${deployServiceAccountEmail}:roles/pubsub.editor`);
    expect(iamGrants).toContain(`serviceAccount:${deployServiceAccountEmail}:roles/redis.admin`);
    expect(iamGrants).toContain(`serviceAccount:${deployServiceAccountEmail}:roles/cloudtasks.queueAdmin`);
    expect(setupResources.google_project_iam_custom_role?.environment_budgets).toBeDefined();

    // Removing prepare-queues later leaves bootstrap intact and removes Pub/Sub roles cleanly.
    const removedQueues = buildGcpPreparationConfiguration({
      gcpProjectId: projectId,
      deployServiceAccountEmail,
      runtimeServiceAccountEmail,
      enableApis: ['pubsub.googleapis.com'],
      grantRoles: [],
      runtimeGrantRoles: [],
      runtimeServiceAccountGrantRoles: [],
    });
    const afterQueueRemoval = composeGcpProjectConfiguration({ bootstrap, ...extraContributions, 'prepare-queues': removedQueues });
    const afterRoles = Object.values(
      (afterQueueRemoval.files['project-setup.tf.json'] as { resource: Record<string, Record<string, Record<string, unknown>>> }).resource.google_project_iam_member ?? {}
    ).map((r) => r.role);
    expect(afterRoles).not.toContain('roles/pubsub.editor');
    expect(afterRoles).toContain('roles/storage.admin');
  });

  it('includes keyless impersonation in base breakdown and renders capabilities in review HTML', () => {
    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'hls',
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'northamerica-northeast2' },
          services: { web: { workloadKind: 'web' } },
          storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'northamerica-northeast2', injectInto: ['web'] } },
        },
      },
    });
    const addons = declaredGcpBootstrapAddons(spec, 'staging');
    const summary = gcpBootstrapCapabilitySummaryLines('hls-staging-12345', addons, { useKeylessImpersonation: true });
    expect(summary[0]).toContain('iamcredentials.googleapis.com');
    expect(summary[0]).toContain('roles/iam.serviceAccountTokenCreator');
    expect(summary[1]).toContain('Declared capability — Cloud Storage buckets (storage)');

    const report = makePlanReport({
      planId: 'setup-11111111-1111-4111-8111-111111111111',
      project: 'hls',
      scope: 'Google Cloud project setup',
      target: 'hls-staging-12345',
      actions: [],
      bootstrapCapabilityAccess: summary,
    });
    const html = renderPlanReportHtml(report);
    expect(html).toContain('Permissions by capability');
    expect(html).toContain('iamcredentials.googleapis.com');
    expect(html).toContain('Declared capability — Cloud Storage buckets (storage)');
  });

  it('returns empty add-ons for unknown environments or non-GCS storage providers', () => {
    const r2Spec = projectSpecSchema.parse({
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
    expect(declaredGcpBootstrapAddons(r2Spec, 'nonexistent')).toEqual([]);
    expect(declaredGcpBootstrapAddons(r2Spec, 'staging')).toEqual([]);
  });
});
