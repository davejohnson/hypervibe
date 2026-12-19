/**
 * Runs the managed pinned OpenTofu binary in ordinary acceptance. Uses only
 * the built-in terraform_data resource, so it
 * needs no cloud account; the Cloud Run validation step downloads the pinned
 * Google provider and verifies its checksum.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { buildCloudRunConfiguration, gcpEngineBackend, secretEngineKey } from '../../../providers/gcp/tofu/gcp-engine.backend.js';
import { buildArtifactRegistryConfiguration } from '../../../providers/gcp/tofu/gcp-project.backend.js';
import { gcpBucketBackupProgram } from '../../../providers/gcp/tofu/gcp-bucket-backups.js';
import { backupAccessAddress, backupAccessContribution, projectStorageDefinition, storageDefinitionCondition, verifyBackupAccessPlan } from '../../../providers/gcp/tofu/backup-archive-access.js';
import { transferIsolationContribution } from '../../../providers/gcp/tofu/transfer-isolation.js';
import { reviewGoogleBucketBackupPlan } from '../../../../application/gcp-bucket-backups.js';
import { OpenTofuEngine } from '../engine.js';
import { buildAwsBucketBackup } from '../../../providers/aws/tofu/aws-bucket-backup.config.js';
import { awsEngineBackend } from '../../../providers/aws/tofu/aws-engine.backend.js';
import { buildAwsConfiguration } from '../../../providers/aws/tofu/aws-engine.config.js';
import { buildAzureBucketBackup } from '../../../providers/azure/tofu/azure-bucket-backup.config.js';
import { azureEngineBackend } from '../../../providers/azure/tofu/azure-engine.backend.js';
import { buildAzureEnvironmentConfiguration } from '../../../providers/azure/tofu/azure-engine.config.js';
import { withBackupEnrollmentProvider, frozenEnrollmentWitness } from '../../../providers/backup-enrollment-witness.js';
import { buildCiReleaseConfiguration } from '../../../providers/gcp/tofu/gcp-ci.backend.js';
import { verifyProjectRenamePlan } from '../../../providers/gcp/tofu/project-display-name.js';
import { buildGcpBootstrapConfiguration, buildGcpPreparationConfiguration, defaultGcpPreparationInput, gcpSetupBackend } from '../../../providers/gcp/tofu/gcp-setup.backend.js';
import { composeGcpProjectConfiguration } from '../../../../domain/services/gcp-project-setup.service.js';
import { engineProcessEnv, runTofu } from '../runner.js';
import { materializeWorkingDirectory } from '../workspace.js';
import { builtinBackend, useLiveEngine } from './live-engine.fixture.js';

describe.concurrent('OpenTofu engine (real binary, no cloud writes): generated configuration against pinned providers', () => {
  const live = useLiveEngine();
  const { dataDir } = live;
  let engine: OpenTofuEngine;
  let binary: string;
  beforeAll(() => { engine = live.engine; binary = live.binary; });

  it('validates both file backup jobs and freezes the original native marker revisions across later refreshes', async () => {
    const common = { prefix: 'hv-invoice-prod', programName: 'hv-invoice-backup', environmentId: 'prod', storageName: 'documents', worker: Buffer.from('test worker') };
    const azureId = '11111111-2222-4333-8444-555555555555';
    const aws = buildAwsBucketBackup({ ...common, config: { version: 1, provider: 's3', accountId: '111122223333', region: 'us-east-1',
      sourceBucket: 'hv-native-source', archiveBucket: 'hv-native-archive' } });
    const azure = buildAzureBucketBackup({ ...common, tenantId: azureId, location: 'eastus', config: { version: 1, provider: 'azure-blob',
      subscriptionId: azureId, resourceGroup: 'hv-invoice', sourceAccount: 'hvtestsource01', sourceContainer: 'docs', archiveAccount: 'hvtestarchive01', archiveContainer: 'archive' } });
    const env: Record<string, string> = {};
    for (const name of ['TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR']) if (process.env[name]) env[name] = process.env[name];
    const fixture: EngineConfiguration = { files: { 'enrollment.tf.json': {
      variable: { witness: { type: 'string' } },
      data: { external: { original_markers: { program: [process.execPath, '-e', "process.stdin.pipe(process.stdout);"], query: { witness: '${var.witness}' } } } },
      resource: { terraform_data: { enrollment_witness: frozenEnrollmentWitness } }, output: { enrolled: { value: '${terraform_data.enrollment_witness.output}' } },
    } }, resources: {} };
    for (const [backend, configuration] of [[awsEngineBackend, aws], [azureEngineBackend, azure], [builtinBackend, fixture]] as const) {
      const requirements = withBackupEnrollmentProvider(backend).providerRequirements;
      const work = materializeWorkingDirectory({ parent: dataDir, configuration, requirements });
      const options = { binary, workingDirectory: work, env, redact: [], timeoutMs: 300_000 };
      const init = await runTofu({ kind: 'init' }, options);
      expect(init.exitCode, init.stderr).toBe(0);
      const checked = await runTofu({ kind: 'validate' }, options);
      expect(checked.exitCode, checked.stdout).toBe(0);
      if (backend !== builtinBackend) continue;
      for (const [witness, changes] of [['original', 2], ['copied', 0]] as const) {
        const plan = await runTofu({ kind: 'plan', out: 'witness.tfplan' }, { ...options, env: { ...env, TF_VAR_witness: witness } });
        expect(plan.exitCode, plan.stderr).toBe(changes);
        const applied = await runTofu({ kind: 'apply', planFile: 'witness.tfplan' }, options);
        expect(applied.exitCode, applied.stderr).toBe(0);
        const shown = await runTofu({ kind: 'output' }, options);
        expect(JSON.parse(shown.stdout).enrolled.value).toBe('original');
      }
    }
  }, 300_000);

  it('validates project-shared keyless CI infrastructure with the pinned provider', async () => {
    const configuration = buildCiReleaseConfiguration({ projectId: 'demo-project', projectNumber: '123456789',
      repository: 'owner/app', repositoryId: '345', releases: [{ environmentName: 'staging', branch: 'main', autoDeploy: true }], runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com' });
    expect(await engine.validate(gcpSetupBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates the isolated daily bucket backup, dedicated identities and Cloud Scheduler trigger with the pinned Google provider', async () => {
    const { configuration } = gcpBucketBackupProgram({ projectId: 'demo-project', projectNumber: '123456789', environmentId: 'env123',
      deployEmail: 'deploy@demo-project.iam.gserviceaccount.com', runtimeEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      region: 'us-central1', location: 'US-CENTRAL1', storageName: 'files', bucket: 'demo-original-files', timeCreated: '2026-01-01T00:00:00Z' });
    const work = materializeWorkingDirectory({ parent: dataDir, configuration, requirements: gcpEngineBackend.providerRequirements });
    const options = { binary, workingDirectory: work, redact: [], timeoutMs: 300_000 };
    const initEnv: Record<string, string> = {};
    for (const key of ['TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR']) if (process.env[key]) initEnv[key] = process.env[key];
    const init = await runTofu({ kind: 'init' }, { ...options, env: initEnv });
    expect(init.exitCode, init.stderr).toBe(0);
    // The provider only plans creates. Neither credentials nor a reachable cloud endpoint are available.
    const env = { GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic', GCE_METADATA_HOST: '127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' };
    const plan = await runTofu({ kind: 'plan', out: 'backup.tfplan' }, { ...options, env });
    expect(plan.exitCode, plan.stderr || plan.stdout).toBe(2);
    const shown = await runTofu({ kind: 'show-plan', planFile: 'backup.tfplan' }, { ...options, env });
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(reviewGoogleBucketBackupPlan(JSON.parse(shown.stdout), Object.keys(configuration.resources), {})).toBe(true);
  }, 300_000);

  it('plans the exact daily archive exclusion against synthetic state for a pre-existing migration-isolated Google role', async () => {
    const projectId = 'demo-project', runtimeEmail = 'runtime@demo-project.iam.gserviceaccount.com';
    const target = { projectId, targetRegion: 'us-central1', sourceEnvironmentId: 'rail', sourceRailwayProjectId: 'source', sourceRailwayEnvironmentId: 'prod', targetEnvironmentId: 'gcp' };
    const scope = { projectId, projectNumber: '123456789', runtimeEmail, runtimeUid: '12345', source: 'demo-source', sourceCreated: '2026-01-01T00:00:00Z', archive: 'hv-backup-1234567890abcdef1234-files' };
    const migration = transferIsolationContribution({ target, targetEnvironmentName: 'production', projectNumber: scope.projectNumber, runtimeEmail,
      runtimeUniqueId: scope.runtimeUid, bucket: projectId + '-hv-build-source', bucketTimeCreated: scope.sourceCreated, copyUniqueId: '883', secretCreateTime: scope.sourceCreated });
    const base = { original: buildGcpPreparationConfiguration({ gcpProjectId: projectId, deployServiceAccountEmail: 'deploy@demo-project.iam.gserviceaccount.com',
      runtimeServiceAccountEmail: runtimeEmail, grantRoles: [], enableApis: [], runtimeGrantRoles: ['roles/storage.objectUser'], runtimeServiceAccountGrantRoles: [] }), [migration.id]: migration.configuration };
    const guard = backupAccessContribution(scope);
    const before = storageDefinitionCondition(projectStorageDefinition(composeGcpProjectConfiguration(base), runtimeEmail))!;
    const contributed = composeGcpProjectConfiguration({ ...base, [guard.id]: guard.configuration });
    const grant = projectStorageDefinition(contributed, runtimeEmail), after = storageDefinitionCondition(grant)!;
    const address = backupAccessAddress(runtimeEmail), name = address.split('.')[1]!;
    const configuration = { files: { 'project-setup.tf.json': { provider: { google: [{ project: projectId }] }, resource: { google_project_iam_member: { [name]: grant } } } }, resources: { [address]: contributed.resources[address]! } };
    const work = materializeWorkingDirectory({ parent: dataDir, configuration, requirements: gcpEngineBackend.providerRequirements });
    const env: Record<string,string> = {};
    for (const key of ['TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR']) if (process.env[key]) env[key] = process.env[key];
    const init = await runTofu({ kind: 'init' }, { binary, workingDirectory: work, env, redact: [], timeoutMs: 300000 });
    expect(init.exitCode, init.stderr).toBe(0);
    const state = path.join(work, 'prior.tfstate'), plan = path.join(work, 'role.tfplan');
    fs.writeFileSync(state, JSON.stringify({ version: 4, serial: 1, resources: [{ mode: 'managed', type: 'google_project_iam_member', name,
      provider: 'provider["registry.opentofu.org/hashicorp/google"]', instances: [{ schema_version: 0, attributes: { project: projectId,
        member: 'serviceAccount:' + runtimeEmail, role: 'roles/storage.objectUser', condition: [before], etag: 'Bw==',
        id: projectId + '/roles/storage.objectUser/serviceAccount:' + runtimeEmail + '/' + before.title } }] }] }));
    const offline = engineProcessEnv({ ...env, GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic', GCE_METADATA_HOST: '127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' });
    await promisify(execFile)(binary, ['plan', '-no-color', '-refresh=false', '-state=' + state, '-out=' + plan], { cwd: work, env: offline, timeout: 300000 });
    const result = await runTofu({ kind: 'show-plan', planFile: plan }, { binary, workingDirectory: work, env, redact: [], timeoutMs: 300000 });
    expect(result.exitCode).toBe(0);
    expect(verifyBackupAccessPlan(JSON.parse(result.stdout), { scope, before, after })).toBe(true);
  }, 300000);

  async function planExistingProject(bootstrap: EngineConfiguration, projectId: string, billing: string) {
    const { google_project } = (bootstrap.files['bootstrap.tf.json'] as { resource: { google_project: unknown } }).resource;
    const configuration = { resources: bootstrap.resources, files: { 'project.tf.json': { provider: { google: [{ project: projectId }] }, resource: { google_project } } } };
    const work = materializeWorkingDirectory({ parent: dataDir, configuration, requirements: gcpEngineBackend.providerRequirements });
    const env: Record<string, string> = {};
    for (const key of ['TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR']) if (process.env[key]) env[key] = process.env[key];
    const options = { binary, workingDirectory: work, env, redact: [], timeoutMs: 300000 };
    const init = await runTofu({ kind: 'init' }, options);
    expect(init.exitCode, init.stderr).toBe(0);
    const state = path.join(work, 'old.tfstate'), plan = path.join(work, 'project.tfplan');
    const providerLabels = { 'goog-terraform-provisioned': 'true' };
    fs.writeFileSync(state, JSON.stringify({ version: 4, serial: 1, resources: [{ mode: 'managed', type: 'google_project', name: 'hypervibe',
      provider: 'provider["registry.opentofu.org/hashicorp/google"]', instances: [{ schema_version: 1, attributes: {
        id: 'projects/' + projectId, project_id: projectId, number: '123456789', name: 'Hypervibe', billing_account: billing,
        auto_create_network: true, deletion_policy: 'PREVENT', labels: {}, terraform_labels: providerLabels, effective_labels: providerLabels,
      } }] }] }));
    const offline = engineProcessEnv({ ...env, GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic', GCE_METADATA_HOST: '127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' });
    await promisify(execFile)(binary, ['plan', '-no-color', '-refresh=false', '-state=' + state, '-out=' + plan], { cwd: work, env: offline, timeout: 300000 });
    const shown = await runTofu({ kind: 'show-plan', planFile: plan }, options);
    expect(shown.exitCode, shown.stderr).toBe(0);
    return JSON.parse(shown.stdout);
  }

  it('keeps the current payer and project name when monitoring uses an older project setup', async () => {
    const projectId = 'fixture-project';
    const bootstrap = buildGcpBootstrapConfiguration({ projectId, displayName: 'Original Name', billingAccountName: 'billingAccounts/000000-111111-222222',
      deployServiceAccountEmail: 'deploy@fixture-project.iam.gserviceaccount.com', runtimeServiceAccountEmail: 'runtime@fixture-project.iam.gserviceaccount.com' });
    const setup = composeGcpProjectConfiguration({ bootstrap }, 'observer_0123456789abcdef');
    const document = await planExistingProject(setup, projectId, 'ABC123-456789-DEF012');
    expect(document.resource_changes).toMatchObject([{ address: 'google_project.hypervibe', change: {
      actions: ['no-op'], after: { name: 'Hypervibe', billing_account: 'ABC123-456789-DEF012' },
    } }]);
  }, 300000);

  it('plans only an in-place display name update for a legacy project without Hypervibe creation labels', async () => {
    const projectId = 'fixture-project';
    const billing = 'ABC123-456789-DEF012';
    const displayName = 'Field Notes Production';
    const bootstrap = buildGcpBootstrapConfiguration({ projectId, displayName, billingAccountName: 'billingAccounts/' + billing,
      deployServiceAccountEmail: 'deploy@fixture-project.iam.gserviceaccount.com', runtimeServiceAccountEmail: 'runtime@fixture-project.iam.gserviceaccount.com' });
    const document = await planExistingProject(composeGcpProjectConfiguration({ bootstrap }, 'bootstrap'), projectId, billing);
    const changes = document.resource_changes;
    const review = { projectId, projectNumber: '123456789', billingAccountName: 'billingAccounts/' + billing, scope: 'example/repo', before: 'Hypervibe', after: displayName };
    expect(verifyProjectRenamePlan(document, review)).toBe(true);
    expect(changes).toMatchObject([{ address: 'google_project.hypervibe', change: { actions: ['update'], before: { name: 'Hypervibe' } } }]);
    expect(changes[0].change.after).toEqual({ ...changes[0].change.before, name: displayName });
    for (const change of [{ number: '999' }, { project_id: 'other-project' }, { name: 'Other Name' }, { billing_account: 'other' },
      { deletion_policy: 'ABANDON' }, { labels: { 'managed-by': 'hypervibe' } }]) {
      const modified = structuredClone(document);
      Object.assign(modified.resource_changes[0].change.after, change);
      expect(verifyProjectRenamePlan(modified, review)).toBe(false);
    }
  }, 300000);

  it('validates bootstrap plus later worker and CI access as one shared resource graph', async () => {
    const projectId = 'demo-project';
    const deployServiceAccountEmail = `hypervibe-deploy@${projectId}.iam.gserviceaccount.com`;
    const runtimeServiceAccountEmail = `hypervibe-runtime@${projectId}.iam.gserviceaccount.com`;
    const bootstrap = buildGcpBootstrapConfiguration({ projectId, displayName: 'Demo Project', billingAccountName: 'billingAccounts/ABCDEF-123456-ABCDEF',
      deployServiceAccountEmail, runtimeServiceAccountEmail });
    const worker = defaultGcpPreparationInput(projectId, deployServiceAccountEmail, runtimeServiceAccountEmail);
    worker.enableApis.push('workflows.googleapis.com');
    const configuration = composeGcpProjectConfiguration({ bootstrap,
      workers: buildGcpPreparationConfiguration(worker),
      ci: buildCiReleaseConfiguration({ projectId, projectNumber: '123456789', repository: 'owner/app', repositoryId: '345', releases: [{ environmentName: 'staging', branch: 'main', autoDeploy: true }], runtimeServiceAccountEmail }),
    });
    expect(await engine.validate(gcpSetupBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates the project-shared Artifact Registry with deletion protection against the pinned provider', async () => {
    const configuration = buildArtifactRegistryConfiguration({ projectId: 'demo-project', region: 'us-central1' });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates a budgeted HTTPS frontend and DNS-authorized certificate against the pinned Google provider', async () => {
    const configuration = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', environmentId: 'budgeted-env',
      httpsLoadBalancer: { hostname: 'app.example.com', service: 'web', phase: 'serve', redirectHttp: true },
      services: [{ logicalName: 'web', resourceName: 'web-prod', workload: 'web', public: true,
        runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', initialImage: 'gcr.io/demo-project/app@sha256:' + 'a'.repeat(64) }] });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates generated Cloud Run configuration against the pinned Google provider', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1',
      environmentId: 'env-secret-container',
      secrets: [{ secretId: 'web-api-key', labels: { 'managed-by': 'hypervibe', 'hv-environment': 'env-secret-container' } }],
      adopt: { secrets: ['web-api-key'] },
      services: [{
        logicalName: 'web', resourceName: 'web-staging', workload: 'web',
        initialImage: `us-docker.pkg.dev/demo-project/app/web@sha256:${'a'.repeat(64)}`,
        runtimeServiceAccountEmail: 'web-runtime@demo-project.iam.gserviceaccount.com', public: true,
        env: { NODE_ENV: 'production' }, secretEnv: { API_KEY: { secretId: 'web-api-key', version: '3' } }, healthCheckPath: '/health',
      }],
    });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('plans an explicitly reviewed grant only on the owned secret consumed by Cloud Run', async () => {
    const projectId = 'synthetic-project';
    const environmentId = 'env-staging';
    const runtimeServiceAccountEmail = `runtime@${projectId}.iam.gserviceaccount.com`;
    const consumed = 'staging-api-key';
    const unused = 'staging-unused';
    const input = {
      projectId, environmentId, region: 'us-central1', runtimeServiceAccountEmail,
      services: [{ logicalName: 'web', resourceName: 'web-staging', workload: 'web' as const,
        initialImage: `us-docker.pkg.dev/${projectId}/app/web@sha256:${'a'.repeat(64)}`, public: false,
        runtimeServiceAccountEmail, secretEnv: { API_KEY: { secretId: consumed, version: '1' } },
      }],
      secrets: [consumed, unused].map(secretId => ({ secretId, labels: { 'managed-by': 'hypervibe', 'hv-environment': environmentId } })),
    };
    const legacy = buildCloudRunConfiguration(input);
    const optIn = buildCloudRunConfiguration({ ...input, gcpRuntimeSecretGrants: 'per-secret' });
    const address = `google_secret_manager_secret_iam_member.${secretEngineKey(consumed)}`;
    const env: Record<string, string> = {};
    for (const key of ['TF_PLUGIN_CACHE_DIR', 'TF_CLI_CONFIG_FILE']) if (process.env[key]) env[key] = process.env[key];
    const exec = promisify(execFile);
    const prepare = async (configuration: EngineConfiguration) => {
      const work = materializeWorkingDirectory({ parent: dataDir, configuration, requirements: gcpEngineBackend.providerRequirements });
      fs.writeFileSync(path.join(work, 'secret-access.tftest.hcl'), 'mock_provider "google" {}\nrun "app" { command = apply }\n');
      const init = await runTofu({ kind: 'init' }, { binary, workingDirectory: work, env, redact: [], timeoutMs: 300_000 });
      expect(init.exitCode, init.stderr || init.stdout).toBe(0);
      const result = await exec(binary, ['test', '-json', '-verbose'], { cwd: work, env: engineProcessEnv(env), timeout: 300_000 });
      const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
      type MockResource = { mode: string; type: string; name: string; schema_version: number; values: Record<string, unknown> };
      const resources: MockResource[] = events.find(event => event.type === 'test_state').test_state.values.root_module.resources;
      // Rebuild native state from the mock apply's public JSON. The next run can now
      // plan the other generated configuration against the same installed app.
      const state = path.join(work, 'mock.tfstate');
      fs.writeFileSync(state, JSON.stringify({ version: 4, serial: 1, resources: resources.map(resource => ({
        mode: resource.mode, type: resource.type, name: resource.name, provider: 'provider["registry.opentofu.org/hashicorp/google"]',
        instances: [{ schema_version: resource.schema_version, attributes: resource.values }],
      })) }));
      return { work, state, resources };
    };
    const planTransition = async (work: string, state: string) => {
      const planFile = path.join(work, 'transition.tfplan');
      // Skip refresh; planning only needs the synthetic state and static access token.
      const offline = engineProcessEnv({ ...env, GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic', GCE_METADATA_HOST: '127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '' });
      await exec(binary, ['plan', '-no-color', '-refresh=false', `-state=${state}`, `-out=${planFile}`], { cwd: work, env: offline, timeout: 300_000 });
      const shown = await runTofu({ kind: 'show-plan', planFile }, { binary, workingDirectory: work, env, redact: [] });
      expect(shown.exitCode, shown.stderr).toBe(0);
      const changes: Array<{ address: string; type: string; change: { actions: string[]; after: Record<string, string> | null } }> =
        JSON.parse(shown.stdout).resource_changes;
      return changes.filter(resource => resource.change.actions.some(action => action !== 'no-op'));
    };
    const changedGrants = async (previous: { work: string; state: string }, nextWork: string) => {
      // Mock state invents computed values such as labels. Check the provider's
      // normalizations are identical with or without changing the secret setting.
      const baseline = await planTransition(previous.work, previous.state);
      const changed = await planTransition(nextWork, previous.state);
      const isGrant = (resource: { type: string }) => resource.type.includes('_iam_');
      expect(changed.filter(resource => !isGrant(resource))).toEqual(baseline.filter(resource => !isGrant(resource)));
      return changed.filter(isGrant);
    };
    const existing = await prepare(legacy);
    expect(existing.resources.filter(resource => resource.type.includes('_iam_'))).toEqual([]);
    const enabled = await prepare(optIn);
    const grants = await changedGrants(existing, enabled.work);
    expect(grants.map(grant => grant.address)).toEqual([address]);
    expect(grants[0]!.change).toMatchObject({ actions: ['create'], after: {
      project: projectId, secret_id: consumed, role: 'roles/secretmanager.secretAccessor', member: `serviceAccount:${runtimeServiceAccountEmail}`,
    } });
    expect(optIn.resources[address]).toMatchObject({ requiresConfirm: true });
    const rollback = await changedGrants(enabled, existing.work);
    expect(rollback.map(grant => [grant.address, grant.change.actions])).toEqual([[address, ['delete']]]);
    expect(legacy.resources[address]).toMatchObject({ requiresConfirm: true });
  }, 300_000);

  it('validates Cloud Run wired to engine-managed Cloud SQL', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1',
      database: { instanceName: 'pilot-db-ab12', databaseName: 'app', wireServices: true },
      services: [{
        logicalName: 'web', resourceName: 'web-staging', workload: 'web',
        initialImage: `us-docker.pkg.dev/demo-project/app/web@sha256:${'a'.repeat(64)}`,
        runtimeServiceAccountEmail: 'web-runtime@demo-project.iam.gserviceaccount.com', public: true,
        secretEnv: { DATABASE_URL: { secretId: 'hv-pilot-database-url', version: 'latest' } },
      }],
    });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates adoption of an interrupted Cloud SQL create', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1', services: [],
      database: { instanceName: 'hv-launch-db-1', databaseName: 'app', wireServices: false },
      adopt: { databaseInstance: 'hv-launch-db-1' },
    });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates a scheduled Cloud Run job with its trigger and permission', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1',
      database: { instanceName: 'hv-db-1', databaseName: 'app', wireServices: true },
      services: [{
        logicalName: 'nightly', resourceName: 'nightly-staging', workload: 'job', schedule: '0 3 * * *', timeZone: 'America/New_York',
        jobCommand: 'node scripts/nightly.js', initialImage: `us-docker.pkg.dev/demo-project/app/web@sha256:${'a'.repeat(64)}`,
        runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', public: false,
        secretEnv: { DATABASE_URL: { secretId: 'hv-staging-database-url', version: '2' } },
      }],
    });
    expect(Object.keys(configuration.resources).sort()).toEqual([
      'google_cloud_run_v2_job.nightly', 'google_cloud_run_v2_job_iam_member.nightly_invoker', 'google_cloud_scheduler_job.nightly_schedule',
      'google_sql_database.app', 'google_sql_database_instance.db', 'google_sql_user.worker_waker',
    ]);
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates Memorystore Redis with services wired through the VPC', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1',
      cache: { instanceName: 'hv-staging-cache-1', tier: 'BASIC', memorySizeGb: 1, network: 'default', subnetwork: 'default', wireServices: true },
      services: [{
        logicalName: 'web', resourceName: 'web-staging', workload: 'web',
        initialImage: `us-docker.pkg.dev/demo-project/app/web@sha256:${'a'.repeat(64)}`,
        runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', public: true,
        secretEnv: { REDIS_URL: { secretId: 'hv-staging-redis-url', version: '1' } },
      }],
    });
    const web = (configuration.files['cloudrun.tf.json'] as any).resource.google_cloud_run_v2_service.web.template[0];
    expect(web.vpc_access[0]).toEqual({ network_interfaces: [{ network: 'default', subnetwork: 'default' }], egress: 'PRIVATE_RANGES_ONLY' });
    expect(configuration.resources['google_redis_instance.cache']).toMatchObject({ actionId: 'cache:redis', billable: true });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates a background worker as a worker pool with no port or probe', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1',
      cache: { instanceName: 'hv-staging-cache-1', tier: 'BASIC', memorySizeGb: 1, network: 'default', subnetwork: 'default', wireServices: true },
      services: [{
        logicalName: 'worker', resourceName: 'worker-staging', workload: 'worker',
        initialImage: `us-docker.pkg.dev/demo-project/app/worker@sha256:${'a'.repeat(64)}`,
        runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', public: false,
      }],
    });
    const pool = (configuration.files['workerpools.tf.json'] as any).resource.google_cloud_run_v2_worker_pool.worker;
    expect(pool.scaling).toEqual([{ scaling_mode: 'MANUAL', manual_instance_count: 1 }]);
    expect(pool.template[0].containers[0].ports).toBeUndefined();
    expect(configuration.files['cloudrun.tf.json']).toEqual({});
    // A worker that was once a service has that service retired, not left unmanaged.
    expect(configuration.resources['google_cloud_run_v2_service.worker']).toMatchObject({ actionId: 'service:worker' });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates an on-demand worker: pool at zero, scheduled waker, read-only IAM database user', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      database: { instanceName: 'hv-staging-db-1', databaseName: 'app', wireServices: true },
      services: [{
        logicalName: 'worker', resourceName: 'worker-staging', workload: 'worker',
        initialImage: `us-docker.pkg.dev/demo-project/app/worker@sha256:${'a'.repeat(64)}`,
        runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', public: false,
        pendingWorkQuery: "SELECT count(*) FROM jobs WHERE status IN ('queued', 'running')",
      }],
    });
    const files = configuration.files as any;
    const pool = files['workerpools.tf.json'].resource.google_cloud_run_v2_worker_pool.worker;
    expect(pool.scaling).toEqual([{ scaling_mode: 'MANUAL', manual_instance_count: 0 }]);
    expect(pool.lifecycle[0].ignore_changes).toContain('scaling[0].manual_instance_count');
    const workflow = files['workerpools.tf.json'].resource.google_workflows_workflow.worker_waker.source_contents;
    expect(workflow).toContain('executeSql');
    expect(workflow).not.toMatch(/[^$]\$\{/);
    expect(files['jobs.tf.json'].resource.google_cloud_scheduler_job.worker_waker.schedule).toBe('* * * * *');
    expect(files['cloudsql.tf.json'].resource.google_sql_user.worker_waker).toMatchObject({ name: 'runtime@demo-project.iam', type: 'CLOUD_IAM_SERVICE_ACCOUNT' });
    // Google refuses to delete a PostgreSQL login that holds grants (live 2026-11-20: "cannot be dropped because
    // some objects depend on it"), which stopped the database from being removed. The login goes with its instance instead.
    expect(files['cloudsql.tf.json'].resource.google_sql_user.worker_waker.deletion_policy).toBe('ABANDON');
    expect(configuration.resources['google_workflows_workflow.worker_waker']).toMatchObject({ actionId: 'service:worker' });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates a queue-triggered on-demand worker: internal Cloud Run service, Cloud Tasks wake queue, and paused fallback schedule', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      services: [
        {
          logicalName: 'web', resourceName: 'web-staging', workload: 'web',
          initialImage: `us-docker.pkg.dev/demo-project/app/web@sha256:${'a'.repeat(64)}`,
          runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', public: true,
        },
        {
          logicalName: 'worker', resourceName: 'worker-staging', workload: 'worker', queueOnDemand: true,
          initialImage: `us-docker.pkg.dev/demo-project/app/worker@sha256:${'b'.repeat(64)}`,
          runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', public: false,
        },
      ],
    });
    const files = configuration.files as any;
    expect(files['workerpools.tf.json']).toEqual({});
    expect(files['cloudrun.tf.json'].resource.google_cloud_run_v2_service.worker.ingress).toBe('INGRESS_TRAFFIC_INTERNAL_ONLY');
    expect(files['cloudtasks.tf.json'].resource.google_cloud_tasks_queue.worker_wake.http_target[0].http_method).toBe('POST');
    expect(files['jobs.tf.json'].resource.google_cloud_scheduler_job.worker_fallback.paused).toBe(true);
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates AWS and Azure queue-triggered on-demand workers against their pinned providers', async () => {
    const awsConfig = buildAwsConfiguration({
      accountId: '111122223333', region: 'us-east-1', prefix: 'hv-demo-staging', environmentId: 'env-1',
      parameterPath: '/hypervibe/env-1/', auroraAutoPauses: true, nativeMonitoring: true,
      database: { clusterArn: 'arn:aws:rds:us-east-1:111122223333:cluster:hv-demo-shared-postgres', name: 'app_staging' },
      services: [{ logicalName: 'web', resourceName: 'hv-demo-staging-web', initialImageUri: '111122223333.dkr.ecr.us-east-1.amazonaws.com/hv-demo-staging:v1', public: true }],
      workers: [{ logicalName: 'worker', resourceName: 'hv-demo-staging-worker', initialImageUri: '111122223333.dkr.ecr.us-east-1.amazonaws.com/hv-demo-staging:v1', queueOnDemand: true, startCommand: 'node worker.js' }],
      jobs: [{ logicalName: 'nightly', resourceName: 'hv-demo-staging-nightly', initialImageUri: '111122223333.dkr.ecr.us-east-1.amazonaws.com/hv-demo-staging:v1', schedule: '0 3 * * *', command: ['sh', '-c', 'node nightly.js'] }],
      secretKeys: ['API_KEY'], secretScopes: { API_KEY: ['worker'] },
    });
    expect(await engine.validate(awsEngineBackend, awsConfig)).toEqual({ ok: true });

    const azureId = '11111111-2222-4333-8444-555555555555';
    const azureConfig = buildAzureEnvironmentConfiguration({
      kind: 'environment', tenantId: azureId, subscriptionId: azureId, resourceGroup: 'hv-demo', location: 'eastus2',
      prefix: 'hv-demo-staging', environmentId: 'env-1', environmentName: 'staging',
      shared: {
        registryId: `/subscriptions/${azureId}/resourceGroups/hv-demo/providers/Microsoft.ContainerRegistry/registries/hvdemoreg`,
        registryLoginServer: 'hvdemoreg.azurecr.io',
        appsEnvironmentId: `/subscriptions/${azureId}/resourceGroups/hv-demo/providers/Microsoft.App/managedEnvironments/hv-demo-shared-apps`,
      },
      vault: { id: `/subscriptions/${azureId}/resourceGroups/hv-demo/providers/Microsoft.KeyVault/vaults/hv-demo-kv`, uri: 'https://hv-demo-kv.vault.azure.net/' },
      services: [{ logicalName: 'web', resourceName: 'hv-demo-staging-web', initialImage: 'hvdemoreg.azurecr.io/app:v1', public: true, targetPort: 8080 }],
      workers: [{ logicalName: 'worker', resourceName: 'hv-demo-staging-worker', initialImage: 'hvdemoreg.azurecr.io/app:v1', queueOnDemand: true, targetPort: 8080 }],
      secretKeys: ['API_KEY'], secretServices: { API_KEY: ['worker'] },
    });
    expect(await engine.validate(azureEngineBackend, azureConfig)).toEqual({ ok: true });
  }, 300_000);

  it('validates Pub/Sub queues (runtime access comes from the queue setup add-on)', async () => {
    const configuration = buildCloudRunConfiguration({
      projectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      queues: [{ name: 'emails', topicId: 'emails-abc123', ackDeadlineSeconds: 30 }],
      services: [],
    });
    expect(Object.keys(configuration.resources).sort()).toEqual([
      'google_pubsub_subscription.queue_emails', 'google_pubsub_subscription_iam_member.queue_emails_subscriber',
      'google_pubsub_topic.queue_emails', 'google_pubsub_topic_iam_member.queue_emails_publisher',
    ]);
    expect(configuration.resources['google_pubsub_topic.queue_emails']).toMatchObject({ dataBearing: true });
    expect(await engine.validate(gcpEngineBackend, configuration)).toEqual({ ok: true });
  }, 300_000);

  it('validates an environment with no services (teardown)', async () => {
    const empty = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', services: [] });
    expect(await engine.validate(gcpEngineBackend, empty)).toEqual({ ok: true });
  }, 300_000);
});
