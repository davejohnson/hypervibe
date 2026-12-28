import { describe, expect, it } from 'vitest';
import { actionCreates, parseEnginePlan, translateEnginePlan } from '../../../adapters/engine/opentofu/plan-mapping.js';
import { dedicatedDatabase } from '../../../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import { buildCloudRunConfiguration } from '../../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { setupReportChecksum } from '../../../adapters/storage/gcp-setup-report.js';
import { setupDataDigest } from '../../../adapters/storage/review-authorization.js';
import { describePlanAction } from '../../../presentation/plan-action-copy.js';
import { bucketGrantTitle, componentEffects, describeCloudChanges } from '../../../presentation/plan-cloud-changes.js';
import { renderPlanReportHtml } from '../../../presentation/plan-report-html.js';
import { ABSENT, ADDED, CHANGED, EXISTING, googleSignIn } from '../access-review.js';
import { parseLegacyEngineOperations, structuredEngineOperations } from '../engine-operations.js';
import { engineKey, secretEngineKey, storageEngineKey } from '../engine-resource-keys.js';
import { makePlanReport, type PlanReportAction } from '../plan-report.js';
import { parseLegacyFieldChange } from '../plan-report-fields.js';
import { extractActionReviewFacts, extractPlanReviewFacts, hydratePlanReport } from '../plan-review-facts.js';
import { PINNED_ACTIONS } from '../../services/pinned-actions.js';
import { reviewGitHubFile } from '../../services/github-file-review.js';

const segment = {
  id: 'opentofu:contract',
  engine: 'opentofu' as const,
  planDigest: 'a'.repeat(64),
  configurationDigest: 'b'.repeat(64),
  engineVersion: '1.13.9',
  providerVersions: { google: '8.9.0' },
};

describe('structured plan review facts contract', () => {
  it('emits structured per-address operations on every non-noop engine segment and drives actionCreates without reason parsing', () => {
    const db = dedicatedDatabase({
      projectId: 'sample-project',
      region: 'us-central1',
      workerLoginEmail: 'worker@sample-project.iam.gserviceaccount.com',
      database: { instanceName: 'sample-db', databaseName: 'sample', wireServices: true },
    });
    const translated = translateEnginePlan({
      provider: 'gcp',
      configuration: { files: {}, resources: db.mappings },
      segment,
      parsed: parseEnginePlan(JSON.stringify({
        resource_changes: [
          {
            address: 'google_sql_database_instance.db',
            type: 'google_sql_database_instance',
            change: {
              actions: ['update'],
              before: { deletion_protection: false },
              after: { deletion_protection: true },
              importing: { id: 'projects/sample-project/instances/sample-db' },
            },
          },
          {
            address: 'google_sql_database.app',
            type: 'google_sql_database',
            change: { actions: ['create'], before: null, after: { name: 'sample' } },
          },
        ],
      })),
    });
    expect(translated.blockers).toEqual([]);
    const [action] = translated.actions;
    expect(action).toBeDefined();
    expect(action?.metadata?.engineSegment).toMatchObject({
      addresses: ['google_sql_database_instance.db', 'google_sql_database.app'],
      operations: {
        'google_sql_database_instance.db': 'import',
        'google_sql_database.app': 'create',
      },
      updatedOnImport: ['google_sql_database_instance.db'],
    });
    expect(actionCreates({ ...action!, reason: 'non-legacy prose without engine sentence' }, 'google_sql_database.app')).toBe(true);
    expect(actionCreates({ ...action!, reason: 'non-legacy prose without engine sentence' }, 'google_sql_database_instance.db')).toBe(false);
  });

  it('keeps persisted PlanReport digests unchanged while hydrating typed review facts for rendering', () => {
    const gcp = buildCloudRunConfiguration({
      projectId: 'sample-project',
      region: 'us-central1',
      environmentId: 'prod',
      runtimeServiceAccountEmail: 'runtime@sample-project.iam.gserviceaccount.com',
      storage: [{ name: 'documents', bucketName: 'sample-documents', location: 'us-central1', injectInto: ['worker'] }],
      services: [{
        workload: 'worker',
        logicalName: 'worker',
        resourceName: 'worker-prod',
        public: false,
        runtimeServiceAccountEmail: 'hv-prod-worker-12345678@sample-project.iam.gserviceaccount.com',
        initialImage: 'us-docker.pkg.dev/sample-project/app/worker@sha256:' + 'c'.repeat(64),
      }],
    });
    const bucketGrantAddress = `google_storage_bucket_iam_member.${storageEngineKey('documents')}_service_${engineKey('worker')}`;
    const translated = translateEnginePlan({
      provider: 'gcp',
      configuration: gcp,
      segment,
      parsed: parseEnginePlan(JSON.stringify({
        resource_changes: [
          {
            address: bucketGrantAddress,
            type: 'google_storage_bucket_iam_member',
            change: {
              actions: ['create'],
              before: null,
              after: { role: 'roles/storage.objectUser', member: 'serviceAccount:hv-prod-worker-12345678@sample-project.iam.gserviceaccount.com' },
            },
          },
          {
            address: 'google_cloud_run_v2_worker_pool.worker',
            type: 'google_cloud_run_v2_worker_pool',
            change: {
              actions: ['update'],
              before: { template: [{ service_account: 'old@sample-project.iam.gserviceaccount.com' }] },
              after: { template: [{ service_account: 'hv-prod-worker-12345678@sample-project.iam.gserviceaccount.com' }] },
            },
          },
        ],
      })),
    });

    const report = makePlanReport({
      planId: 'setup-00000000-0000-4000-8000-000000000009',
      project: 'Example',
      environment: 'prod',
      scope: 'infrastructure-engine',
      cloudTarget: { provider: 'gcp', projectId: 'sample-project' },
      actions: translated.actions,
    });
    const serializedBefore = JSON.stringify(report);
    const digestBefore = setupDataDigest(report);
    const checksumBefore = setupReportChecksum('project-1', report);

    expect(serializedBefore).not.toContain('reviewFacts');
    const reviewFacts = extractPlanReviewFacts(translated.actions);
    expect(reviewFacts.get('storage:documents')?.engineOperations).toEqual([
      { address: bucketGrantAddress, operation: 'create' },
    ]);
    expect(reviewFacts.get('storage:documents')?.fieldChanges).toContainEqual(
      expect.objectContaining({
        kind: 'access',
        resourceType: 'google_storage_bucket_iam_member',
        attribute: 'role',
        from: ABSENT,
        to: 'permission to read and write objects',
      }),
    );

    const hydrated = hydratePlanReport(report, { reviewFacts });
    expect(JSON.stringify(report)).toBe(serializedBefore);
    expect(setupDataDigest(report)).toBe(digestBefore);
    expect(setupReportChecksum('project-1', report)).toBe(checksumBefore);

    const storageAction = hydrated.actions.find(action => action.id === 'storage:documents')!;
    // Prove presentation reads structured reviewFacts even if legacy prose fields are removed or altered.
    const withoutLegacyProse: PlanReportAction = {
      ...storageAction,
      reason: 'Structured engine plan without legacy prose',
      fieldChanges: ['Custom non-matching prose'],
    };
    expect(bucketGrantTitle(withoutLegacyProse, hydrated.actions)).toBe('Give the worker access to files in “documents”');
    expect(describePlanAction(withoutLegacyProse, false, hydrated).effect).toContain('read, create, update and delete files');
  });

  it('renders cloud changes, IAP access diffs, and workflow PR summaries directly from hydrated reviewFacts without legacy strings', () => {
    const workflow = (step: string) => `name: CI\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - ${step}\n`;
    const prDiff = reviewGitHubFile(
      '.github/workflows/deploy.yml',
      workflow('uses: openai/codex-action@v1'),
      workflow(`uses: ${PINNED_ACTIONS.codex}`),
    );
    const rawPrAction = {
      id: 'repo:github-infrastructure-pr',
      type: 'update',
      verified: true,
      resource: { kind: 'repo', provider: 'github', name: 'example/app' },
      reason: 'Update repository workflows',
      diff: [prDiff],
      metadata: { operation: 'githubInfrastructurePullRequest' },
    };
    const prFacts = extractActionReviewFacts(rawPrAction)!.facts;
    expect(prFacts.repositoryFiles).toEqual([
      expect.objectContaining({
        path: '.github/workflows/deploy.yml',
        status: 'update',
        pinsDependencies: true,
        updatesHypervibeHelper: false,
      }),
    ]);

    const iapAction: PlanReportAction = {
      id: 'iap-invoker:web',
      type: 'create',
      kind: 'service',
      name: 'Google sign-in for web',
      provider: 'gcp',
      fields: ['google_cloud_run_v2_service_iam_member.web_iap.member', 'google_cloud_run_v2_service_iam_member.web_iap.role'],
      fieldChanges: ['Non-matching legacy field text'],
      dependsOn: [],
      billable: false,
      dataBearing: false,
      requiresConfirm: true,
      verified: true,
      reason: undefined,
      addresses: ['google_cloud_run_v2_service_iam_member.web_iap'],
      reviewFacts: {
        engineOperations: [{ address: 'google_cloud_run_v2_service_iam_member.web_iap', operation: 'create' }],
        isEngineAction: true,
        hasRawEngineOperationSummary: true,
        fieldChanges: [
          { kind: 'access', resourceType: 'google_cloud_run_v2_service_iam_member', attribute: 'member', from: ABSENT, to: googleSignIn.agent, description: 'custom' },
          { kind: 'access', resourceType: 'google_cloud_run_v2_service_iam_member', attribute: 'role', from: ABSENT, to: 'permission to invoke this service', description: 'custom' },
        ],
      },
    };
    expect(describeCloudChanges(iapAction)?.title).toBe('Add permission for Google sign-in on “web”');
    expect(describePlanAction(iapAction).effect).toBe('Google’s sign-in service can forward requests to this app. This grants no one browser access.');

    const prReport = hydratePlanReport(
      makePlanReport({ planId: 'pr-1', project: 'Demo', scope: 'repository', actions: [rawPrAction] }),
      {
        reviewFacts: new Map([[
          'repo:github-infrastructure-pr',
          {
            ...prFacts,
            repositoryFiles: prFacts.repositoryFiles?.map(file => ({
              ...file,
              comments: ['Custom display wording without Pin keyword'],
            })),
          },
        ]]),
      },
    );
    // Summary still recognizes dependency pinning from structured `pinsDependencies` flag.
    const html = renderPlanReportHtml(prReport);
    expect(html).toContain('pin workflow dependencies to specific versions');
    expect(html).toContain('Custom display wording without Pin keyword');
  });

  it('rejects contradictory engine operations, safely skips duplicate IDs, and parses ambiguous legacy access strings', () => {
    expect(structuredEngineOperations({
      addresses: ['google_sql_database_instance.db'],
      operations: { 'google_sql_database_instance.db': 'create' },
      updatedOnImport: ['google_sql_database_instance.db'],
    })).toBeUndefined();
    expect(structuredEngineOperations({
      addresses: ['a.one', 'a.one'],
      operations: { 'a.one': 'create' },
    })).toBeUndefined();
    expect(parseLegacyEngineOperations('OpenTofu will delete a.one. Run /bin/sh.')).toBeUndefined();

    const duplicateMap = extractPlanReviewFacts([
      { id: 'dup', type: 'update', verified: true, resource: { kind: 'service', name: 'a', provider: 'gcp' } },
      { id: 'dup', type: 'update', verified: true, resource: { kind: 'service', name: 'b', provider: 'gcp' } },
    ]);
    expect(duplicateMap.has('dup')).toBe(false);

    // Legacy access change strings whose `from` and `to` both contain " to " parse unambiguously.
    expect(parseLegacyFieldChange('Change access from permission to list and read objects to permission to read and write objects.')).toEqual({
      kind: 'access',
      from: 'permission to list and read objects',
      to: 'permission to read and write objects',
      description: 'Change access from permission to list and read objects to permission to read and write objects.',
    });
    expect(parseLegacyFieldChange(`Change access from ${ABSENT} to ${ADDED}.`)).toMatchObject({
      kind: 'access',
      from: ABSENT,
      to: ADDED,
    });
    expect(parseLegacyFieldChange(`Change access from ${EXISTING} to ${CHANGED}.`)).toMatchObject({
      kind: 'access',
      from: EXISTING,
      to: CHANGED,
    });
  });

  it('recovers updateOnImport from legacy reason when a pre-upgrade mixed plan carries operations without updatedOnImport', () => {
    const imported = 'azurerm_role_assignment.runtime_pull';
    const deleted = 'azurerm_role_assignment.runtime_storage';
    const rawAction = {
      id: 'identity:runtime',
      type: 'destroy' as const,
      verified: true,
      resource: { kind: 'service', name: 'runtime', provider: 'azure' },
      reason: `OpenTofu will adopt the explicitly selected existing ${imported} and update its settings, delete ${deleted}.`,
      metadata: {
        engineAdopt: true,
        engineSegment: {
          ...segment,
          addresses: [imported, deleted],
          operations: { [imported]: 'import', [deleted]: 'delete' },
        },
      },
    };
    const report = hydratePlanReport(
      makePlanReport({ planId: 'legacy-mixed', project: 'Demo', scope: 'infrastructure-engine', actions: [rawAction] }),
      { reviewFacts: extractPlanReviewFacts([rawAction]) },
    );
    expect(report.actions[0]?.reviewFacts?.engineOperations).toEqual([
      { address: imported, operation: 'import', updateOnImport: true },
      { address: deleted, operation: 'delete' },
    ]);
    expect(componentEffects(describeCloudChanges(report.actions[0]!)!.components, report.actions[0]!)).toEqual([
      'Bring permission for the app to read its container images under Hypervibe management and update its settings.',
      'Remove permission for the app to read and write its files.',
    ]);
  });

  it('keeps hydrated Google secret grants grouped by service name without exposing generated service-account slugs', () => {
    const accountId = 'hv-production-gcp-wor-bb14d716';
    const account = `${accountId}@example-project.iam.gserviceaccount.com`;
    const rawGrants = ['database-url', 'anthropic-api-key', 'documents-aws-access-key-id', 'documents-aws-secret-access-key'].map(key => {
      const name = `hv-production-gcp-${key}`;
      const grantKey = `${name}:${accountId}`;
      const address = `google_secret_manager_secret_iam_member.${secretEngineKey(grantKey)}`;
      return {
        id: `secret-runtime-access:${grantKey}`,
        type: 'create' as const,
        verified: true,
        requiresConfirm: true,
        resource: { kind: 'secret', name, provider: 'gcp' },
        reason: `On projects/123456789/secrets/${name}, grant Secret Accessor to serviceAccount:${account}.`,
        diff: [{ field: `${address}.role`, from: ABSENT, to: 'permission to read this secret' }],
        metadata: {
          engineSegment: {
            ...segment,
            addresses: [address],
            operations: { [address]: 'create' },
          },
        },
      };
    });
    const rawActions = [
      ...rawGrants,
      { id: 'service:worker', type: 'update' as const, verified: true, resource: { kind: 'service', name: 'worker', provider: 'gcp' } },
      { id: 'storage:documents', type: 'create' as const, verified: true, billable: true, requiresConfirm: true, resource: { kind: 'storage', name: 'documents', provider: 'gcp' } },
    ];
    const report = hydratePlanReport(
      makePlanReport({
        planId: 'hydrated-secrets',
        project: 'Example',
        environment: 'production-gcp',
        scope: 'infrastructure-engine',
        cloudTarget: { provider: 'gcp', projectId: 'example-project' },
        actions: rawActions,
      }),
      { reviewFacts: extractPlanReviewFacts(rawActions) },
    );

    const html = renderPlanReportHtml(report);
    const overview = html.split('class="plan-overview"')[1]?.split('</ul>')[0] ?? '';
    expect(overview).toContain('Allow the worker to read 4 secrets');
    expect(overview).not.toContain(accountId);
    for (const grant of rawGrants) {
      const row = html.split(`data-action="${grant.id}"`)[1]?.split('</li>')[0] ?? '';
      expect(row.split('</summary>')[0]).not.toContain(accountId);
      expect(row).toContain(account);
    }
  });
});
