/**
 * Runs the managed pinned OpenTofu binary in ordinary acceptance. Uses only
 * the built-in terraform_data resource, so it
 * needs no cloud account; the Cloud Run validation step downloads the pinned
 * Google provider and verifies its checksum.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineConfiguration, EngineStateIdentity, InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import { buildCloudRunConfiguration, gcpEngineBackend, secretEngineKey } from '../../../providers/gcp/tofu/gcp-engine.backend.js';
import { buildArtifactRegistryConfiguration } from '../../../providers/gcp/tofu/gcp-project.backend.js';
import { gcpBucketBackupProgram } from '../../../providers/gcp/tofu/gcp-bucket-backups.js';
import { backupAccessAddress, backupAccessContribution, projectStorageDefinition, storageDefinitionCondition, verifyBackupAccessPlan } from '../../../providers/gcp/tofu/backup-archive-access.js';
import { transferIsolationContribution } from '../../../providers/gcp/tofu/transfer-isolation.js';
import { reviewGoogleBucketBackupPlan } from '../../../../application/gcp-bucket-backups.js';
import { OpenTofuEngine } from '../engine.js';
import { buildAwsBucketBackup } from '../../../providers/aws/tofu/aws-bucket-backup.config.js';
import { awsEngineBackend } from '../../../providers/aws/tofu/aws-engine.backend.js';
import { buildAzureBucketBackup } from '../../../providers/azure/tofu/azure-bucket-backup.config.js';
import { azureEngineBackend } from '../../../providers/azure/tofu/azure-engine.backend.js';
import { withBackupEnrollmentProvider, frozenEnrollmentWitness } from '../../../providers/backup-enrollment-witness.js';
import { ensureEngineBinary } from '../install.js';
import { buildCiReleaseConfiguration } from '../../../providers/gcp/tofu/gcp-ci.backend.js';
import { verifyProjectRenamePlan } from '../../../providers/gcp/tofu/project-display-name.js';
import { buildGcpBootstrapConfiguration, buildGcpPreparationConfiguration, defaultGcpPreparationInput, gcpSetupBackend } from '../../../providers/gcp/tofu/gcp-setup.backend.js';
import { composeGcpProjectConfiguration } from '../../../../domain/services/gcp-project-setup.service.js';
import { recordStateWrite, stateBeforeReviewedWrite, stateWriteReceiptPath } from '../state-write.js';
import { engineProcessEnv, runTofu } from '../runner.js';
import { configurationDigest, encryptionEnvironment, engineStatePaths, fileDigest, loadOrCreateStatePassphrase, materializeWorkingDirectory } from '../workspace.js';

const SECRET = 'hv-representative-secret-7f3a9c';
const cipher = { encrypt: (v: string) => Buffer.from(v).toString('base64'), decrypt: (v: string) => Buffer.from(v, 'base64').toString() };

const builtinBackend: InfrastructureEngineBackend = {
  provider: 'test', engine: 'opentofu', capabilities: ['hosting'], providerRequirements: {},
  buildConfiguration: () => { throw new Error('unused'); },
  buildAuthenticationProbe: () => { throw new Error('unused'); },
};

function config(resources: Record<string, Record<string, unknown>>): EngineConfiguration {
  return {
    files: {
      'main.tf.json': {
        variable: { secret: { type: 'string', sensitive: true } },
        resource: { terraform_data: resources },
      },
    },
    resources: Object.fromEntries(Object.keys(resources).map((name) => [
      `terraform_data.${name}`, { actionId: `service:${name}`, kind: 'service' as const, name },
    ])),
  };
}

const auth = { env: { TF_VAR_secret: SECRET }, redact: [SECRET] };

describe('OpenTofu engine (real binary, no cloud writes)', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-engine-'));
  let engine: OpenTofuEngine;
  let binary: string;
  beforeAll(async () => {
    const previous = process.env.HYPERVIBE_DATA_DIR;
    process.env.HYPERVIBE_DATA_DIR = dataDir;
    try {
      const installed = await ensureEngineBinary();
      if (!installed.ok) throw new Error(installed.error);
      binary = installed.binary;
      engine = new OpenTofuEngine({ binary, cipher, dataDir, pluginCacheDir: path.join(dataDir, 'plugins'), timeoutMs: 300_000 });
    } finally {
      if (previous === undefined) delete process.env.HYPERVIBE_DATA_DIR;
      else process.env.HYPERVIBE_DATA_DIR = previous;
    }
  }, 300_000);
  afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const state: EngineStateIdentity = { provider: 'test', projectId: 'p1', environmentId: 'e1', partition: 'environment' };
  const paths = engineStatePaths(state, dataDir);
  fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });

  it('plans and applies from a second installation while keeping the other project resource', async () => {
    // A private local backend stands in for the project-owned backend. Each operator
    // has independent keys and plan files. The built-in resource needs no cloud access.
    const projectDir = fs.mkdtempSync(path.join(dataDir, 'project-'));
    const projectFile = path.join(projectDir, 'state');
    const projectKey = 'project-owned-example-passphrase-123456789';
    const firstDir = fs.mkdtempSync(path.join(dataDir, 'first-'));
    const secondDir = fs.mkdtempSync(path.join(dataDir, 'second-'));
    const operator = (home: string, prefix: string) => new OpenTofuEngine({ binary, dataDir: home, cipher: {
      encrypt: plain => prefix + ':' + plain,
      decrypt: value => { if (!value.startsWith(prefix + ':')) throw new Error('Wrong operator'); return value.slice(prefix.length + 1); },
    } });
    const projectAuth = { ...auth, projectState: () => ({
      backend: { local: { path: projectFile } }, encryption: encryptionEnvironment(projectKey, 'project').TF_ENCRYPTION!,
    }) };
    const identity: EngineStateIdentity = { ...state, environmentId: 'team' };
    const target = { backend: builtinBackend, auth: projectAuth, state: identity };
    const first = operator(firstDir, 'alice');
    const both = config({ retired: { input: 'first' }, retained: { input: 'second' } });
    const initial = await first.plan({ ...target, configuration: both, planId: 'create' });
    if (!initial.ok) throw new Error(initial.error);
    const addresses = Object.keys(both.resources);
    expect((await first.apply({ ...target, planId: 'create', segment: { ...initial.segment, addresses }, approvedAddresses: addresses })).outcomes)
      .toEqual(Object.fromEntries(addresses.map(address => [address, 'succeeded'])));
    const inspect = (engine: OpenTofuEngine) => engine.inspectState({ ...target, configuration: both,
      project: raw => Object.fromEntries((raw as { values: { root_module: { resources: Array<{ address: string; values: { id: string } }> } } })
        .values.root_module.resources.map(r => [r.address, r.values.id])) });
    const original = await inspect(first);
    if (!original.ok || !original.present) throw new Error('First operator has no applied state');
    const earlier = await first.plan({ ...target, configuration: { ...config({ retained: { input: 'changed by Alice' } }), resources: both.resources }, planId: 'outdated' });
    if (!earlier.ok) throw new Error(earlier.error);
    const offline = firstDir + '-offline';
    fs.renameSync(firstDir, offline);
    const second = operator(secondDir, 'bob');
    const expanded = config({ retired: { input: 'first' }, retained: { input: 'second' }, added: { input: 'third' } });
    const addition = await second.plan({ ...target, configuration: expanded, planId: 'add' });
    if (!addition.ok) throw new Error(addition.error);
    expect(addition.actions.filter(a => a.type !== 'noop').map(a => [a.id, a.type])).toEqual([['service:added', 'create']]);
    const adding = ['terraform_data.added'];
    expect((await second.apply({ ...target, planId: 'add', segment: { ...addition.segment, addresses: adding }, approvedAddresses: adding })).outcomes)
      .toEqual({ 'terraform_data.added': 'succeeded' });
    const expandedState = await inspect(second);
    if (!expandedState.ok || !expandedState.present) throw new Error('Teammate could not read the expanded state');
    expect(expandedState.value).toMatchObject(original.value);
    const remaining = config({ retained: { input: 'second' }, added: { input: 'third' } });
    const preview = await second.plan({ ...target, configuration: remaining, planId: 'remove' });
    if (!preview.ok) throw new Error(preview.error);
    expect(preview.actions.filter(a => a.type !== 'noop').map(a => [a.id, a.type])).toEqual([['service:retired', 'destroy']]);
    const deletion = ['terraform_data.retired'];
    const result = await second.apply({ ...target, planId: 'remove', segment: { ...preview.segment, addresses: deletion }, approvedAddresses: deletion });
    expect(result.outcomes).toEqual({ 'terraform_data.retired': 'succeeded' });
    expect(await inspect(second)).toEqual({ ok: true, present: true, value: { 'terraform_data.retained': original.value['terraform_data.retained'], 'terraform_data.added': expandedState.value['terraform_data.added'] } });
    fs.renameSync(offline, firstDir);
    const stale = await first.apply({ ...target, planId: 'outdated', segment: { ...earlier.segment, addresses }, approvedAddresses: addresses });
    expect(stale.outcomes).toEqual(Object.fromEntries(addresses.map(address => [address, 'not_started'])));
    expect(stale.diagnostics.join(' ')).toMatch(/stale/i);
    const again = await second.plan({ ...target, configuration: remaining, planId: 'verify' });
    expect(again.ok && again.actions.map(a => a.type)).toEqual(['noop', 'noop']);
    const missingLineage = { ...target.auth, projectState: () => ({ ...projectAuth.projectState(), lineage: 'b7c5e265-f9e6-4b75-afcc-600c8b6102ac' }) };
    expect(await second.plan({ ...target, auth: missingLineage, configuration: expanded, planId: 'wrong-state' })).toMatchObject({ ok: false, stage: 'project state' });
  }, 300_000);

  it('prevents legacy plans and saved applies from writing a partition after another environment claims it', async () => {
    const shared = { ...state, environmentId: 'shared-testing', partition: 'project-shared' } as const;
    let enrolled = false;
    const legacy = new OpenTofuEngine({ binary, cipher, dataDir, projectOwnsSharedPartition: (s: EngineStateIdentity) => enrolled && s.environmentId === shared.environmentId });
    const target = { backend: builtinBackend, state: shared, auth, configuration: config({shared: {input: 'original'}}) };
    const reviewed = await legacy.plan({ ...target, planId: 'before-enrollment' });
    if (!reviewed.ok) throw new Error(reviewed.error);
    enrolled = true;
    const addresses = ['terraform_data.shared'];
    const stale = await legacy.apply({ ...target, planId: 'before-enrollment', segment: {...reviewed.segment, addresses}, approvedAddresses: addresses });
    expect(stale.outcomes).toEqual({ 'terraform_data.shared': 'not_started' });
    expect(await legacy.plan({ ...target, planId: 'after-enrollment' })).toMatchObject({ok:false, stage:'project state'});
    expect(fs.existsSync(engineStatePaths(shared, dataDir).statePath)).toBe(false);
  }, 300_000);

  it('preserves a lower-serial destination with the same lineage, including a write racing the transfer', async () => {
    const identity: EngineStateIdentity = { ...state, environmentId: 'divergent' };
    const target = { backend: builtinBackend, state: identity };
    const destination = path.join(dataDir, 'remote-divergent');
    const projectAuth = { ...auth, projectState: () => ({ backend: { local: { path: destination } },
      encryption: encryptionEnvironment('only-the-project-can-read-this-new-key-0000', 'project').TF_ENCRYPTION! }) };
    const localPath = engineStatePaths(identity, dataDir).statePath;
    const transfer = (client = engine) => client.migrateProjectState({ ...target, auth: projectAuth, sourceDigest: fileDigest(localPath) });
    const change = async (planId: string, access: typeof auth, resources: Record<string, {input: string}>, address: string) => {
      const plan = await engine.plan({ ...target, planId, auth: access, configuration: config(resources) });
      if (!plan.ok) throw new Error(plan.error);
      const addresses = ['terraform_data.' + address];
      expect((await engine.apply({ ...target, planId, auth: access, segment: { ...plan.segment, addresses }, approvedAddresses: addresses })).outcomes)
        .toEqual({ [addresses[0]!]: 'succeeded' });
    };
    const exactNumber = '${tonumber("9007199254740993")}';
    await change('divergent-base', auth, { original: {input: exactNumber} }, 'original');
    const first = await transfer();
    expect(first).toMatchObject({ ok: true });
    const original = fileDigest(destination);
    expect(await transfer()).toEqual(first);
    expect(fileDigest(destination)).toBe(original);
    await change('divergent-remote', projectAuth, { original: {input: exactNumber}, destination_only: {input: 'retain'} }, 'destination_only');
    for (const input of ['step1', 'step2', 'step3']) await change('divergent-' + input, auth, { original: {input} }, 'original');
    const metadata = async (file: string, encryption: string) => {
      const cwd = materializeWorkingDirectory({ parent: dataDir, configuration: {files:{}, resources:{}}, requirements:{}, statePath: file });
      const env = engineProcessEnv({TF_ENCRYPTION: encryption});
      await promisify(execFile)(binary, ['init', '-input=false', '-lockfile=readonly'], {cwd, env});
      const {stdout} = await promisify(execFile)(binary, ['state', 'pull'], {cwd, env});
      const snapshot = JSON.parse(stdout) as {lineage:string; serial:number; resources:Array<{name:string; instances:Array<{attributes:{id:string}}>}>};
      return {lineage: snapshot.lineage, serial: snapshot.serial,
        retainedId: snapshot.resources.find(r => r.name === 'destination_only')?.instances[0]?.attributes.id};
    };
    const sourceMetadata = await metadata(localPath, encryptionEnvironment(loadOrCreateStatePassphrase(engineStatePaths(identity, dataDir), cipher)).TF_ENCRYPTION!);
    const destinationMetadata = await metadata(destination, projectAuth.projectState().encryption);
    expect(sourceMetadata.lineage).toBe(destinationMetadata.lineage);
    expect(sourceMetadata.serial).toBeGreaterThan(destinationMetadata.serial);
    expect(destinationMetadata.retainedId).toEqual(expect.any(String));
    const retained = fileDigest(destination);
    expect(await transfer()).toMatchObject({ ok: false, error: expect.stringMatching(/already contains different/) });
    expect(fileDigest(destination)).toBe(retained);

    const wrapper = (name: string, commands: string[]) => {
      const script = path.join(dataDir, name + '.sh');
      fs.writeFileSync(script, ['#!/bin/sh', ...commands, 'exec ' + JSON.stringify(binary) + ' "$@"'].join('\n'), {mode: 0o700});
      return new OpenTofuEngine({ binary: script, cipher, dataDir });
    };
    const attempted = path.join(dataDir, 'unknown-destination-push');
    const unreadable = wrapper('unreadable', [
      'if [ "$1" = state ] && [ "$2" = pull ] && grep -Fq ' + JSON.stringify(destination) + ' ./*.tf.json; then exit 1; fi',
      'if [ "$1" = state ] && [ "$2" = push ]; then touch ' + JSON.stringify(attempted) + '; fi',
    ]);
    expect(await transfer(unreadable)).toMatchObject({ok:false, error: expect.stringMatching(/could not be read/i)});
    expect(fs.existsSync(attempted)).toBe(false);
    expect(fileDigest(destination)).toBe(retained);

    // Introduce the independently applied state after the empty read, immediately before
    // the pinned binary acquires its native state lock. Never alter either state document.
    fs.renameSync(destination, destination + '.racing');
    const racing = wrapper('race', ['if [ "$1" = state ] && [ "$2" = push ]; then',
      '  mv ' + JSON.stringify(destination + '.racing') + ' ' + JSON.stringify(destination) + ' || exit 1', 'fi']);
    expect(await transfer(racing)).toMatchObject({ ok: false });
    expect(fileDigest(destination)).toBe(retained);
  }, 300_000);

  it('moves an existing reviewed local partition without the original operator key on the new installation', async () => {
    const identity: EngineStateIdentity = { ...state, environmentId: 'existing-team' };
    const target = { backend: builtinBackend, state: identity };
    const configuration = config({ retained: { input: 'original' }, retired: { input: '${terraform_data.retained.id}' } });
    configuration.files['outputs.tf.json'] = { output: { retained_value: {value: '${toset([var.secret])}', sensitive: true} } };
    const created = await engine.plan({ ...target, auth, configuration, planId: 'legacy' });
    if (!created.ok) throw new Error(created.error);
    const addresses = Object.keys(configuration.resources);
    expect((await engine.apply({ ...target, auth, planId: 'legacy', segment: { ...created.segment, addresses }, approvedAddresses: addresses })).outcomes)
      .toEqual({ 'terraform_data.retained': 'succeeded', 'terraform_data.retired': 'succeeded' });
    const originalPath = engineStatePaths(identity, dataDir).statePath;
    const destination = path.join(dataDir, 'project-migrated');
    const projectAuth = { ...auth, projectState: () => ({ backend: { local: { path: destination } },
      encryption: encryptionEnvironment('only-the-project-can-read-this-new-key-0000', 'project').TF_ENCRYPTION! }) };
    const sourceDigest = fileDigest(originalPath);
    const migration = new OpenTofuEngine({ binary, cipher, dataDir, appliedDeclarations: () => addresses.map(address => ({ address,
      kind: 'service', name: configuration.resources[address]!.name, actionId: configuration.resources[address]!.actionId,
      planId: 'legacy', configurationDigest: configurationDigest(configuration) })) });
    const scope = { provider: 'aws' as const, prefix: 'legacy', accountId: '111122223333', region: 'us-east-1' };
    const reviewed = await migration.reviewMigrationOwnership({ ...target, auth: projectAuth, scope });
    if (!reviewed.ok || !reviewed.digest) throw new Error('No verified previous service declaration');
    const migrated = await migration.migrateProjectState({ ...target, auth: projectAuth, sourceDigest, scope, ownershipDigest: reviewed.digest });
    expect(migrated, JSON.stringify(migrated)).toMatchObject({ ok: true, lineage: expect.any(String) });
    expect(fileDigest(originalPath)).toBe(sourceDigest);
    const other = new OpenTofuEngine({ binary, cipher: { encrypt: () => { throw new Error('private key used'); }, decrypt: () => { throw new Error('private key used'); } },
      dataDir: fs.mkdtempSync(path.join(dataDir, 'new-installation-')) });
    const planned = await other.plan({ ...target, auth: projectAuth, configuration, planId: 'verify-migration' });
    expect(planned.ok && planned.actions.map(action => action.type)).toEqual(['noop', 'noop']);
    const trimmed = config({ retained: { input: 'original' } });
    trimmed.files['outputs.tf.json'] = configuration.files['outputs.tf.json'];
    const removal = await other.plan({ ...target, auth: projectAuth, configuration: trimmed, planId: 'first-clone-change' });
    if (!removal.ok) throw new Error(removal.error);
    expect(removal.blockers).toEqual([]);
    expect(removal.actions.filter(a => a.type !== 'noop').map(a => [a.id, a.type])).toEqual([['service:retired', 'destroy']]);
    const retired = ['terraform_data.retired'];
    expect((await other.apply({ ...target, auth: projectAuth, planId: 'first-clone-change', segment: { ...removal.segment, addresses: retired }, approvedAddresses: retired })).outcomes)
      .toEqual({ 'terraform_data.retired': 'succeeded' });
  }, 300_000);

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

  it('plans only an in-place display name update for a legacy project without Hypervibe creation labels', async () => {
    const projectId = 'fixture-project';
    const billing = 'ABC123-456789-DEF012';
    const displayName = 'Field Notes Production';
    const bootstrap = buildGcpBootstrapConfiguration({ projectId, displayName, billingAccountName: 'billingAccounts/' + billing,
      deployServiceAccountEmail: 'deploy@fixture-project.iam.gserviceaccount.com', runtimeServiceAccountEmail: 'runtime@fixture-project.iam.gserviceaccount.com' });
    const { google_project } = (bootstrap.files['bootstrap.tf.json'] as { resource: { google_project: unknown } }).resource;
    const configuration = { resources: bootstrap.resources, files: { 'project.tf.json': { provider: { google: [{ project: projectId }] }, resource: { google_project } } } };
    const work = materializeWorkingDirectory({ parent: dataDir, configuration, requirements: gcpEngineBackend.providerRequirements });
    const env: Record<string, string> = {};
    for (const key of ['TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR']) if (process.env[key]) env[key] = process.env[key];
    const options = { binary, workingDirectory: work, env, redact: [], timeoutMs: 300000 };
    const init = await runTofu({ kind: 'init' }, options);
    expect(init.exitCode, init.stderr).toBe(0);
    const state = path.join(work, 'old.tfstate'), plan = path.join(work, 'rename.tfplan');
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
    const document = JSON.parse(shown.stdout);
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

  it('plans, applies, reaches noop and rejects a stale saved plan, with secrets encrypted at rest', async () => {
    const configuration = config({ app: { input: '${var.secret}' } });
    const first = await engine.plan({ backend: builtinBackend, configuration, auth, state, planId: 'plan-1' });
    if (!first.ok) throw new Error(first.error);
    expect(first.blockers).toEqual([]);
    expect(first.actions.map((a) => [a.id, a.type])).toEqual([['service:app', 'create']]);
    expect(fs.readFileSync(first.planFile).includes(SECRET)).toBe(false);
    expect(fs.existsSync(paths.statePath)).toBe(false);

    const segment = first.actions[0]!.metadata!.engineSegment as any;
    const applied = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-1', segment, approvedAddresses: segment.addresses });
    expect(applied.outcomes).toEqual({ 'terraform_data.app': 'succeeded' });
    const inspected = await engine.inspectState({ backend: builtinBackend, configuration, auth, state,
      project: value => {
        const resources = (value as { values: { root_module: { resources: Array<{ address: string; values: { id: string } }> } } }).values.root_module.resources;
        return resources.map(resource => ({ address: resource.address, id: resource.values.id }));
      } });
    expect(inspected).toEqual({ ok: true, present: true, value: [{ address: 'terraform_data.app', id: expect.any(String) }] });
    expect(JSON.stringify(inspected)).not.toContain(SECRET);
    expect(await engine.inspectState({ backend: builtinBackend, configuration, auth, state,
      project: () => { throw Error(`malformed private state ${SECRET}`); } })).toMatchObject({ ok: false, stage: 'state inspection' });

    const stateBytes = fs.readFileSync(paths.statePath, 'utf8');
    expect(stateBytes).not.toContain(SECRET);
    expect(stateBytes).not.toContain('terraform_data');
    const oldCopies = path.join(paths.root, 'backups');
    fs.mkdirSync(oldCopies, { recursive: true });
    fs.writeFileSync(path.join(oldCopies, 'old.tfstate'), 'previously saved');

    const second = await engine.plan({ backend: builtinBackend, configuration, auth, state, planId: 'plan-2' });
    if (!second.ok) throw new Error(second.error);
    expect(second.actions.map((a) => a.type)).toEqual(['noop']);
    expect(second.actions[0]!.metadata).toBeUndefined();

    const priorDigest = fileDigest(paths.statePath);
    const replay = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-1', segment,
      recordPriorStateDigest: true, approvedAddresses: segment.addresses });
    const receipt = JSON.parse(fs.readFileSync(stateWriteReceiptPath(paths), 'utf8'));
    expect(receipt).toMatchObject({ planId: 'plan-1', priorDigest });
    expect(JSON.stringify(receipt)).not.toContain(SECRET);
    expect(replay.outcomes['terraform_data.app']).not.toBe('succeeded');
    expect(replay.diagnostics.join('\n')).toMatch(/stale|plan/i);
    expect(replay.diagnostics.join('\n')).not.toContain(SECRET);
    expect(fs.readdirSync(oldCopies)).toEqual(['old.tfstate']);
    expect(fs.readFileSync(path.join(oldCopies, 'old.tfstate'), 'utf8')).toBe('previously saved');
  }, 300_000);

  it('rejects a tampered saved plan and partial approval without starting', async () => {
    const configuration = config({ app: { input: '${var.secret}' }, extra: { input: 'x' } });
    const planned = await engine.plan({ backend: builtinBackend, configuration, auth, state, planId: 'plan-3' });
    if (!planned.ok) throw new Error(planned.error);
    const segment = planned.actions.find((a) => a.id === 'service:extra')!.metadata!.engineSegment as any;
    const partial = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-3', segment, approvedAddresses: [] });
    expect(partial.diagnostics[0]).toMatch(/approved/);
    fs.appendFileSync(planned.planFile, 'x');
    const tampered = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-3', segment, approvedAddresses: segment.addresses });
    expect(tampered).toEqual({ outcomes: { 'terraform_data.extra': 'not_started' }, diagnostics: ['The saved engine plan changed after review. Re-run hv_plan.'] });
  }, 300_000);

  it('checks the exact private plan values before saving a reviewed change', async () => {
    const isolatedState = { ...state, environmentId: 'review-plan' };
    const plans = engineStatePaths(isolatedState, dataDir).plans;
    const settings = (account: string) => config({ target: { input: { account, credential: '${var.secret}' } } });
    const params = { backend: builtinBackend, auth, state: isolatedState };
    const initial = await engine.plan({ ...params, configuration: settings('old'), planId: 'initial' });
    if (!initial.ok) throw new Error(initial.error);
    const addresses = ['terraform_data.target'];
    expect((await engine.apply({ ...params, planId: 'initial', segment: { ...initial.segment, addresses }, approvedAddresses: addresses })).outcomes)
      .toEqual({ 'terraform_data.target': 'succeeded' });

    type Values = { input: { account: string; credential: string } };
    type Entry = { address: string; change: { before: Values; after: Values; actions: string[] } };
    let observed: unknown;
    const verifyPlannedChanges = (document: unknown) => {
      const entry = (document as { resource_changes: Entry[] }).resource_changes.find(row => row.address === addresses[0]);
      observed = entry?.change;
      return entry?.change.before.input.account === 'old' && entry?.change.after.input.account === 'approved';
    };
    const mismatch = { ok: false, stage: 'plan review', error: 'The saved engine plan does not match the reviewed change.' };
    const denied = await engine.plan({ ...params, configuration: settings('other'), planId: 'wrong-account', verifyPlannedChanges });
    expect(denied).toEqual(mismatch);
    expect(observed).toMatchObject({ actions: ['update'], before: { input: { account: 'old', credential: '[redacted]' } },
      after: { input: { account: 'other', credential: '[redacted]' } } });
    expect(await engine.plan({ ...params, configuration: settings('approved'), planId: 'failed-review',
      verifyPlannedChanges: () => { throw new Error(SECRET); } })).toEqual(mismatch);
    expect(fs.readdirSync(plans).filter(name => /^(wrong-account|failed-review)\./.test(name))).toEqual([]);
    const approved = await engine.plan({ ...params, configuration: settings('approved'), planId: 'exact-account', verifyPlannedChanges });
    if (!approved.ok) throw new Error(approved.error);
    expect(approved.actions.map(action => action.type)).toEqual(['update']);
    expect(JSON.stringify(approved)).not.toContain(SECRET);
    expect(fs.existsSync(approved.planFile)).toBe(true);
  }, 300_000);

  it('reads the saved plan back at apply and applies nothing unless it does what was reviewed', async () => {
    const isolatedState = { ...state, environmentId: 'review-apply' };
    const params = { backend: builtinBackend, auth, state: isolatedState };
    const addresses = ['terraform_data.server'];
    type Shown = { resource_changes: Array<{ address: string; change: { actions: string[]; before: { input?: string } | null; after: { input?: string } | null } }> };
    const does = (operation: string, name: string) => (shown: unknown) => {
      const change = (shown as Shown).resource_changes.find((row) => row.address === addresses[0])?.change;
      return change?.actions.join(',') === operation && (change.before ?? change.after)?.input === name;
    };
    const refused = { outcomes: { 'terraform_data.server': 'not_started' }, diagnostics: ['The saved engine plan does not do what was reviewed. Nothing was applied. Re-run hv_plan.'] };
    const created = await engine.plan({ ...params, configuration: config({ server: { input: 'server-a' } }), planId: 'make' });
    if (!created.ok) throw new Error(created.error);
    const make = { ...created.segment, addresses };
    // The same saved plan, offered as a delete, as a create of another server, and with a review that fails outright.
    for (const verifySavedPlan of [does('delete', 'server-a'), does('create', 'server-b'), () => { throw new Error(SECRET); }]) {
      expect(await engine.apply({ ...params, planId: 'make', segment: make, approvedAddresses: addresses, verifySavedPlan })).toEqual(refused);
    }
    expect((await engine.apply({ ...params, planId: 'make', segment: make, approvedAddresses: addresses, verifySavedPlan: does('create', 'server-a') })).outcomes).toEqual({ 'terraform_data.server': 'succeeded' });

    // A saved delete cannot be applied under approval of anything else, and names what saved state holds.
    const removed = await engine.plan({ ...params, configuration: config({ server: { input: 'server-a' } }), planId: 'unmake', destroy: true });
    if (!removed.ok) throw new Error(removed.error);
    const unmake = { ...removed.segment, addresses };
    expect(await engine.apply({ ...params, planId: 'unmake', segment: unmake, approvedAddresses: addresses, verifySavedPlan: does('create', 'server-a') })).toEqual(refused);
    expect(await engine.apply({ ...params, planId: 'unmake', segment: unmake, approvedAddresses: addresses, verifySavedPlan: does('delete', 'server-b') })).toEqual(refused);
    expect((await engine.apply({ ...params, planId: 'unmake', segment: unmake, approvedAddresses: addresses, verifySavedPlan: does('delete', 'server-a') })).outcomes).toEqual({ 'terraform_data.server': 'succeeded' });
  }, 300_000);

  it('reports partial failure per address', async () => {
    const failing = { input: 'boom', provisioner: [{ 'local-exec': { command: 'exit 1' } }] };
    const configuration = config({ app: { input: '${var.secret}' }, good: { input: 'ok' }, bad: failing });
    const planned = await engine.plan({ backend: builtinBackend, configuration, auth, state, planId: 'plan-4' });
    if (!planned.ok) throw new Error(planned.error);
    const addresses = planned.actions.flatMap((a) => ((a.metadata?.engineSegment as any)?.addresses ?? []) as string[]);
    const segment = { ...(planned.actions.find((a) => a.metadata)!.metadata!.engineSegment as any), addresses };
    const result = await engine.apply({ backend: builtinBackend, auth, state, planId: 'plan-4', segment, approvedAddresses: addresses });
    expect(result.outcomes).toMatchObject({ 'terraform_data.good': 'succeeded', 'terraform_data.bad': 'failed' });
  }, 300_000);

  it('refuses to mint a new key for existing state', () => {
    const existing = engineStatePaths({ ...state, environmentId: 'missing-key' }, dataDir);
    fs.mkdirSync(existing.root, { recursive: true });
    fs.writeFileSync(existing.statePath, 'existing state');
    expect(() => loadOrCreateStatePassphrase(existing, cipher)).toThrow(/original passphrase\.enc/);
    expect(fs.existsSync(existing.passphraseFile)).toBe(false);
    expect(fs.readFileSync(existing.statePath, 'utf8')).toBe('existing state');
  });

  it('recovers only the reviewed, protected resource after a failed create', async () => {
    const isolatedState = { ...state, environmentId: 'protected-recovery' };
    const recoveryPaths = engineStatePaths(isolatedState, dataDir);
    const address = 'terraform_data.protected';
    const configuration = config({
      protected: { input: '${var.secret}', lifecycle: { prevent_destroy: true },
        provisioner: [{ 'local-exec': { command: 'exit 1' } }] },
      sibling: { input: 'unrelated' },
    });
    const params = { backend: builtinBackend, configuration, auth, state: isolatedState };
    const initial = await engine.plan({ ...params, planId: 'first-create' });
    if (!initial.ok) throw new Error(initial.error);
    const addresses = Object.keys(configuration.resources);
    const failed = await engine.apply({ ...params, planId: 'first-create', segment: { ...initial.segment, addresses }, approvedAddresses: addresses });
    expect(failed.outcomes).toMatchObject({ [address]: 'failed', 'terraform_data.sibling': 'succeeded' });
    expect(await engine.plan({ ...params, planId: 'blocked-retry' })).toMatchObject({ ok: false, error: expect.stringContaining('prevent_destroy') });

    type Row = { address: string; tainted?: boolean; values: { id: string } };
    const rows = (value: unknown) => (value as { values: { root_module: { resources: Row[] } } }).values.root_module.resources;
    const identities = (value: unknown) => rows(value).map(row => ({ address: row.address, id: row.values.id, tainted: row.tainted === true }));
    const projection = await engine.inspectState({ ...params, project: identities });
    if (!projection.ok || !projection.present) throw new Error('Expected readable state after partial create.');
    const owned = projection.value.find(row => row.address === address)!;
    expect(owned).toMatchObject({ tainted: true, id: expect.any(String) });
    const verifyResource = (value: unknown, expectedTainted: boolean) => rows(value).some(row =>
      row.address === address && row.values.id === owned.id && (row.tainted === true) === expectedTainted);
    const stateDigest = fileDigest(recoveryPaths.statePath);
    const recovery = { ...params, address, stateDigest, verifyResource };
    recordStateWrite(recoveryPaths, 'previous-setup');
    expect(await engine.recoverTaintedResource({ ...recovery, stateDigest: '0'.repeat(64) })).toMatchObject({ ok: false });
    expect(await engine.recoverTaintedResource({ ...recovery, address: 'terraform_data.sibling' })).toMatchObject({ ok: false });
    expect(await engine.recoverTaintedResource({ ...recovery, verifyResource: () => false })).toMatchObject({ ok: false });
    expect(fileDigest(recoveryPaths.statePath)).toBe(stateDigest);
    expect(stateBeforeReviewedWrite(recoveryPaths, 'previous-setup')?.digest).toBe(stateDigest);
    // A failed process response after the native write is settled by reading the same object.
    const shim = path.join(dataDir, 'tofu-interrupted-response');
    fs.symlinkSync(binary, path.join(dataDir, 'pinned-tofu'));
    fs.writeFileSync(shim, [
      '#!/bin/sh', 'tofu="$(dirname "$0")/pinned-tofu"',
      'if [ "$1" = untaint ]; then',
      '  if [ -f "$(dirname "$0")/refuse-write" ]; then echo "state is locked" >&2; exit 1; fi',
      '  "$tofu" "$@" && exit 17', '  exit 1', 'fi', 'exec "$tofu" "$@"', '',
    ].join('\n'), { mode: 0o700 });
    const interrupted = new OpenTofuEngine({ binary: shim, dataDir, cipher });
    const refuseWrite = path.join(dataDir, 'refuse-write');
    fs.writeFileSync(refuseWrite, '');
    expect(await interrupted.recoverTaintedResource(recovery)).toMatchObject({ ok: false, error: expect.stringContaining('state is locked') });
    expect(fileDigest(recoveryPaths.statePath)).toBe(stateDigest);
    expect(stateBeforeReviewedWrite(recoveryPaths, 'previous-setup')).toBeUndefined();
    fs.unlinkSync(refuseWrite);
    expect(await interrupted.recoverTaintedResource(recovery)).toEqual({ ok: true });
    expect(fs.existsSync(path.join(recoveryPaths.root, 'backups'))).toBe(false);
    expect(fs.statSync(recoveryPaths.statePath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(recoveryPaths.statePath, 'utf8')).not.toContain(SECRET);
    expect(await engine.inspectState({ ...params, project: identities }))
      .toEqual({ ...projection, value: projection.value.map(row => ({ ...row, tainted: false })) });
    expect(await engine.recoverTaintedResource(recovery)).toMatchObject({ ok: false });
    const retry = await engine.plan({ ...params, planId: 'remaining-work' });
    if (!retry.ok) throw new Error(retry.error);
    expect(retry.actions.map(action => action.type)).toEqual(['noop', 'noop']);
  }, 300_000);
});
