/**
 * Recovery DG-011: ordinary infrastructure keeps existing native protection.
 * Uses the real pinned engine. Cloud SQL opt-in plans refresh the Google provider
 * against a local, read-only API fixture. Creation/default tests mock the providers.
 * https://opentofu.org/docs/v1.13/cli/commands/test/
 * https://opentofu.org/docs/v1.13/language/resources/behavior/
 * https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/configure-pitr
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCloudRunConfiguration, gcpEngineBackend } from '../../../providers/gcp/tofu/gcp-engine.backend.js';
import { dedicatedDatabase, GCP_DATABASE_SETUP_LOGIN, matchesDedicatedSetupLogin, reviewDedicatedSetupLogin, reviewDedicatedBackupPlan } from '../../../providers/gcp/tofu/gcp-dedicated-database.js';
import { buildAwsSharedConfiguration } from '../../../providers/aws/tofu/aws-engine.config.js';
import { addAwsRecoveryCopy } from '../../../providers/aws/tofu/aws-recovery-copy.js';
import { addAzureRecoveryCopy } from '../../../providers/azure/tofu/azure-recovery-copy.js';
import { addGoogleRecoveryCopy } from '../../../providers/gcp/tofu/gcp-recovery-copy.js';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { awsEngineBackend } from '../../../providers/aws/tofu/aws-engine.backend.js';
import { buildAzureSharedConfiguration } from '../../../providers/azure/tofu/azure-engine.config.js';
import { azureEngineBackend } from '../../../providers/azure/tofu/azure-engine.backend.js';
import { fullSharedInput } from '../../../providers/azure/tofu/__tests__/azure-fixtures.js';
import type { InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import { databaseHostAccessConfiguration, databaseHostGrantsInState, desiredDatabaseHostGrants, reviewDatabaseHostGrantPlan } from '../../../providers/gcp/tofu/gcp-database-host-access.js';
import { hostAdministrator, hostLoginConfiguration, planHostLogins, reviewHostLoginPlan } from '../../../../application/gcp-database-host-logins.js';
import { reviewHostWorkerSettings } from '../../../../application/gcp-database-worker-settings.js';
import { gcpDatabaseShape } from '../../../../application/gcp-database-shape.js';
import { ensureEngineBinary } from '../install.js';
import { materializeWorkingDirectory } from '../workspace.js';
import { engineProcessEnv, runTofu } from '../runner.js';
import { parseEnginePlan, translateEnginePlan } from '../plan-mapping.js';

const execFileAsync = promisify(execFile);

describe('ordinary database retention plans (real engine, mocked cloud)', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-retention-plan-'));
  let binary: string;
  beforeAll(async () => {
    const previous = process.env.HYPERVIBE_DATA_DIR;
    process.env.HYPERVIBE_DATA_DIR = directory;
    try {
      const installed = await ensureEngineBinary();
      if (!installed.ok) throw new Error(installed.error);
      binary = installed.binary;
    } finally {
      if (previous === undefined) delete process.env.HYPERVIBE_DATA_DIR;
      else process.env.HYPERVIBE_DATA_DIR = previous;
    }
  }, 300_000);
  afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

  async function checkPlan(provider: string, backend: InfrastructureEngineBackend, resource: Record<string, unknown>, assertions: string,
    freshAssertions = '', output: Record<string, unknown> = {}, expectFailure = false) {
    const work = materializeWorkingDirectory({ parent: directory, requirements: backend.providerRequirements,
      configuration: { resources: {}, files: { 'database.tf.json': {
        variable: { seed: { type: 'bool', default: false }, previous: { type: 'any', default: null } }, resource,
        ...(Object.keys(output).length ? { output } : {}),
      } } } });
    fs.writeFileSync(path.join(work, 'retention.tftest.hcl'), `
mock_provider "${provider}" {}
run "new_database" {
  command = plan
  ${freshAssertions}
}
run "existing" {
  command = apply
  variables { seed = true }
}
run "ordinary_plan" {
  command = plan
  ${Object.keys(output).length ? 'variables { previous = run.existing.backup_policy }' : ''}
  ${expectFailure ? 'expect_failures = [google_sql_database_instance.db]' : ''}
  ${assertions}
}
`);
    const env: Record<string, string> = process.env.TF_PLUGIN_CACHE_DIR ? { TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR } : {};
    const init = await runTofu({ kind: 'init' }, { binary, workingDirectory: work, env, redact: [], timeoutMs: 300_000 });
    expect(init.exitCode, init.stderr || init.stdout).toBe(0);
    const result = await execFileAsync(binary, ['test', '-no-color'], { cwd: work, env: engineProcessEnv(env), timeout: 300_000 })
      .then(value => ({ exitCode: 0, output: value.stdout + value.stderr }),
        (error: { code: number; stdout: string; stderr: string }) => ({ exitCode: error.code, output: error.stdout + error.stderr }));
    expect(result.exitCode, result.output).toBe(0);
  }

  it.concurrent('preserves unrelated host IAM while creating, refreshing and removing a conditional cross-project connection with the pinned Google provider', async () => {
    const project = 'owner-project', consumer = 'child-project', email = 'hypervibe-runtime@child-project.iam.gserviceaccount.com';
    const host = { id: 'owner', name: 'owner', instanceName: 'primary-db', gcpProjectId: project, region: 'us-west1', createdAt: '2026-01-01T00:00:00Z' };
    const target = { projectId: 'app', environmentId: 'staging', consumerProjectId: consumer, region: host.region, hostEnvironment: host,
      runtimeServiceAccountEmail: email, clientAccounts: [email], onDemand: false };
    const grants = desiredDatabaseHostGrants(target, false);
    const original = { role: 'roles/cloudsql.client', members: ['serviceAccount:unrelated@owner-project.iam.gserviceaccount.com'] };
    let policy = { version: 3, etag: 'YWJj', bindings: [original] };
    let writes = 0;
    const server = http.createServer(async (req, res) => {
      const pathname = new URL(req.url!, 'http://fixture.test').pathname;
      if (req.method !== 'POST' || !pathname.includes('/projects/' + project + ':')) { res.writeHead(404).end(); return; }
      let body = '';
      for await (const chunk of req) body += chunk.toString();
      if (pathname.endsWith(':setIamPolicy')) { policy = JSON.parse(body).policy; writes++; }
      else if (!pathname.endsWith(':getIamPolicy')) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(policy));
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const program = databaseHostAccessConfiguration({}, grants);
      program.files['fixture.tf.json'] = { provider: { google: [{ project,
        resource_manager_custom_endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/' }] } };
      const work = materializeWorkingDirectory({ parent: directory, requirements: gcpEngineBackend.providerRequirements, configuration: program });
      const initEnv: Record<string, string> = {};
      for (const key of ['TF_PLUGIN_CACHE_DIR', 'TF_CLI_CONFIG_FILE']) if (process.env[key]) initEnv[key] = process.env[key];
      const runtime = { binary, workingDirectory: work, redact: [], env: { ...initEnv, GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic', GCE_METADATA_HOST: '127.0.0.1:1',
        HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' } };
      const init = await runTofu({ kind: 'init' }, { ...runtime, env: initEnv });
      expect(init.exitCode, init.stderr).toBe(0);
      for (const step of ['create', 'refresh', 'remove']) {
        if (step === 'remove') fs.writeFileSync(path.join(work, 'database-host-access.tf.json'), JSON.stringify(databaseHostAccessConfiguration(grants, {}).files['database-host-access.tf.json']));
        const planFile = step + '.tfplan';
        const planned = await runTofu({ kind: 'plan', out: planFile }, runtime);
        expect(planned.exitCode, planned.stderr).toBe(step === 'refresh' || step === 'empty' ? 0 : 2);
        const shown = await runTofu({ kind: 'show-plan', planFile }, runtime);
        const document = JSON.parse(shown.stdout);
        expect(reviewDatabaseHostGrantPlan(document, step === 'create' ? {} : grants, step === 'remove' ? {} : grants),
          JSON.stringify(document.resource_changes)).toBe(true);
        if (step === 'refresh') continue;
        const applied = await runTofu({ kind: 'apply', planFile }, runtime);
        expect(applied.exitCode, applied.stderr).toBe(0);
        const state = await runTofu({ kind: 'show-state' }, runtime);
        expect(databaseHostGrantsInState(JSON.parse(state.stdout), target)).toEqual(step === 'remove' ? {} : grants);
        expect(policy.bindings).toContainEqual(original);
      }
      expect(writes).toBe(2);
      expect(policy.bindings).toEqual([original]);
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  }, 120_000);

  it.concurrent.each(['google', 'google-backup', 'aws', 'azure'])('validates an isolated recovery copy with the pinned %s provider', async provider => {
    const config: EngineConfiguration = { files: {}, resources: {} };
    const base = { database: 'app', point: { at: '2026-05-01T12:30:00Z' } };
    const group = '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/hv-demo';
    const tenantId = '00000000-0000-0000-0000-000000000002';
    let backend: InfrastructureEngineBackend;
    if (provider.startsWith('google')) {
      backend = gcpEngineBackend;
      addGoogleRecoveryCopy(config, { ...base, owner: { tag: 'hv-environment', value: 'env1' }, point: provider === 'google' ? base.point : { backupRunId: '1234' }, source: 'demo-project:us-central1:demo-postgres' });
    } else if (provider === 'aws') {
      backend = awsEngineBackend;
      addAwsRecoveryCopy(config, { ...base, source: 'arn:aws:rds:us-east-1:111122223333:cluster:demo-postgres' });
    } else {
      backend = azureEngineBackend;
      config.files['azure.tf.json'] = { provider: { azurerm: [{ features: [{}], subscription_id: group.split('/')[2] }] } };
      addAzureRecoveryCopy(config, { tenantId, location: 'eastus', resourceGroup: 'hv-demo' }, { ...base,
        source: group + '/providers/Microsoft.DBforPostgreSQL/flexibleServers/demo-postgres',
        sharedLabel: 'testing', privateSubnetId: group + '/providers/Microsoft.Network/virtualNetworks/demo-net/subnets/endpoints',
        dnsZoneId: group + '/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com',
        principalId: tenantId, principalName: 'deploy' });
    }
    const work = materializeWorkingDirectory({ parent: directory, requirements: backend.providerRequirements, configuration: config });
    const env: Record<string, string> = process.env.TF_PLUGIN_CACHE_DIR ? { TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR } : {};
    const options = { binary, workingDirectory: work, env, redact: [], timeoutMs: 300_000 };
    const init = await runTofu({ kind: 'init' }, options);
    expect(init.exitCode, init.stderr || init.stdout).toBe(0);
    const validate = await runTofu({ kind: 'validate' }, options);
    expect(validate.exitCode, validate.stderr || validate.stdout).toBe(0);
    // Exercise real OpenTofu conditions with a stand-in for the native data source.
    if (provider.startsWith('google')) return; // The Google REST fixture below exercises both source ownership outcomes.
    const native = provider === 'aws' ? 'aws_rds_cluster' : 'azurerm_postgresql_flexible_server';
    const providerName = provider === 'aws' ? 'aws' : 'azurerm';
    const sourceFields = (owner: string) => provider === 'aws' ? {
      arn: 'arn:aws:rds:us-east-1:111122223333:cluster:demo-postgres', engine: 'aurora-postgresql', db_subnet_group_name: 'demo-subnets',
      vpc_security_group_ids: ['sg-0123456789abcdef0'], tags: { 'managed-by': 'hypervibe', 'hv-environment': owner },
    } : { id: group + '/providers/Microsoft.DBforPostgreSQL/flexibleServers/demo-postgres', tags: { 'managed-by': 'hypervibe', 'hv-shared': owner } };
    const expectedOwner = provider === 'aws' ? 'shared-testing' : 'testing';
    fs.writeFileSync(path.join(work, 'recovery.tftest.hcl'), 'mock_provider "' + providerName + '" {\n'
      + (provider === 'azure' ? 'mock_resource "azurerm_postgresql_flexible_server" { defaults = { id = "' + group + '/providers/Microsoft.DBforPostgreSQL/flexibleServers/demo-copy" } }\n' : '') + '}\n' +
      [expectedOwner, 'another-owner'].map((owner, index) => 'run "source_' + index + '" {\n command = plan\n override_data {\n target = data.'
        + native + '.restore_source\n values = ' + JSON.stringify(sourceFields(owner)) + '\n }\n'
        + (index ? 'expect_failures = [' + native + '.restore_copy]\n' : '') + '}').join('\n'));
    await execFileAsync(binary, ['test', '-no-color'], { cwd: work, env: engineProcessEnv(env), timeout: 300_000 });

  }, 300_000);

  function gcpConfiguration(size?: 'medium', automatedBackups?: true, adopt?: boolean) {
    const shape = gcpDatabaseShape({ provider: 'cloudsql', engine: 'postgres', ...(size ? { size } : {}) });
    return buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', environmentId: 'env-1', services: [],
      ...(adopt ? { adopt: { databaseInstance: 'existing-production-db' } } : {}),
      database: { instanceName: 'existing-production-db', databaseName: 'app', wireServices: false, ...shape, automatedBackups } });
  }

  function gcpInstance(size?: 'medium', automatedBackups?: true, adopt?: boolean) {
    const configuration = gcpConfiguration(size, automatedBackups, adopt);
    const sql = configuration.files['cloudsql.tf.json'] as { resource: { google_sql_database_instance: { db: Record<string, any> } } };
    return structuredClone(sql.resource.google_sql_database_instance.db);
  }

  it('creates, retains and deletes only the hosted tenant setup and worker logins with the pinned Google provider', async () => {
    const project = 'demo-owner', instance = 'owned-instance', worker = 'runtime@demo-child.iam';
    const target = {
      projectId: 'app', childId: 'preview-id', host: {
        name: 'primary', id: 'owner-id', gcpProjectId: project,
        instanceName: instance, region: 'us-central1', createdAt: '2026-01-01T00:00:00Z'
      }, workerEmail: worker + '.gserviceaccount.com'
    };
    const admin = hostAdministrator(target.childId);
    const native = new Map<string, string>([['app_a', 'BUILT_IN']]);
    const calls: string[] = [];
    let workerOverride: Record<string, unknown> = {};
    const server = http.createServer(async (request, response) => {
      const url = new URL(request.url!, 'http://fixture');
      const reply = (body: unknown, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (url.pathname.endsWith('/users')) {
        if (request.method === 'GET') {
          // Google's users.list example omits the built-in type and includes the IAM type.
          // https://docs.cloud.google.com/sql/docs/postgres/add-manage-iam-users#list-iam-users
          reply({ kind: 'sql#usersList', items: [...native].map(([name, type]) => ({
            kind: 'sql#user', name, host: '', project, instance, ...(type !== 'BUILT_IN' && { type }), ...(name === worker && workerOverride),
          })) });
          return;
        }
        if (request.method === 'POST') {
          let body = '';
          for await (const chunk of request) body += chunk;
          const user = JSON.parse(body);
          if (native.has(user.name) || !(user.name === admin && user.password?.length >= 32 || user.name === worker && user.type === 'CLOUD_IAM_SERVICE_ACCOUNT')) {
            reply({}, 409); return;
          }
          native.set(user.name, user.type || 'BUILT_IN'); calls.push('create ' + user.name);
        } else if (request.method === 'DELETE') {
          const name = url.searchParams.get('name')!;
          if (![worker, admin].includes(name)) { reply({}, 403); return; }
          native.delete(name); calls.push('delete ' + name);
        } else { reply({}, 405); return; }
        reply({ name: 'test-operation', status: 'DONE' }); return;
      }
      if (url.pathname.endsWith('/instances/' + instance)) reply({ project, name: instance, databaseVersion: 'POSTGRES_16', settings: { activationPolicy: 'ALWAYS' } });
      else if (url.pathname.endsWith('/operations/test-operation')) reply({ name: 'test-operation', status: 'DONE' });
      else reply({}, 404);
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const localOrigin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const fetchFixture = globalThis.fetch;
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      expect(String(url)).toBe(`https://sqladmin.googleapis.com/v1/projects/${project}/instances/${instance}/users`);
      expect(init?.method ?? 'GET').toBe('GET');
      return fetchFixture(localOrigin + new URL(String(url)).pathname, init);
    });
    try {
      const config = hostLoginConfiguration(target, false);
      config.files['fixture.tf.json'] = { provider: { google: [{ project, sql_custom_endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/sql/v1beta4/' }] } };
      const work = materializeWorkingDirectory({ parent: directory, requirements: gcpEngineBackend.providerRequirements, configuration: config });
      const initEnv: Record<string, string> = {};
      for (const key of ['TF_PLUGIN_CACHE_DIR', 'TF_CLI_CONFIG_FILE']) if (process.env[key]) initEnv[key] = process.env[key];
      const runtime = {
        binary, workingDirectory: work, redact: [], env: {
          ...initEnv, GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic', GCE_METADATA_HOST: '127.0.0.1:1',
          HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1'
        }
      };
      const init = await runTofu({ kind: 'init' }, { ...runtime, env: initEnv });
      expect(init.exitCode, init.stderr).toBe(0);
      for (const step of ['create', 'refresh', 'delete', 'empty']) {
        if (step === 'delete') fs.writeFileSync(path.join(work, 'logins.tf.json'), JSON.stringify(hostLoginConfiguration(target, true).files['logins.tf.json']));
        const file = step + '.tfplan';
        const planned = await runTofu({ kind: 'plan', out: file }, runtime);
        expect(planned.exitCode, planned.stderr).toBe(step === 'refresh' || step === 'empty' ? 0 : 2);
        const shown = JSON.parse((await runTofu({ kind: 'show-plan', planFile: file }, runtime)).stdout);
        if (step === 'empty') {
          expect(reviewHostLoginPlan(shown, target, true, native), JSON.stringify(shown)).toEqual([]);
          expect(reviewHostLoginPlan(shown, target, true, new Map([[admin, 'BUILT_IN']]))).toBeUndefined();
          continue;
        }
        const rows = reviewHostLoginPlan(shown, target, step === 'delete', native);
        expect(rows?.map(row => row.action), JSON.stringify(shown.resource_changes)).toEqual(Array(2).fill(step === 'refresh' ? 'no-op' : step));
        if (step === 'refresh') {
          // Replay the pinned provider's actual refreshed plan through the same native inventory check as hv_plan.
          const preview = () => planHostLogins(target, 'synthetic', {
            plan: async (_configuration, _state, id, review) => review(shown) ? {
              ok: true, actions: [], blockers: [], segment: { id, engine: 'opentofu', engineVersion: '1.13.9',
                configurationDigest: 'a'.repeat(64), planDigest: 'b'.repeat(64), providerVersions: { google: '8.9.0' } },
            } : { ok: false, error: 'Refreshed identities differ.' },
            apply: async () => { throw Error('A preview must not apply a login change.'); },
          }, false);
          await expect(preview()).resolves.toBeUndefined();
          for (workerOverride of [{ type: undefined }, { type: 'CLOUD_IAM_USER' }, { host: '%' }, { project: 'different' }, { instance: 'different' }]) {
            await expect(preview()).resolves.toMatchObject({ blocked: expect.any(String) });
          }
          workerOverride = {};
        }
        if (step === 'create') {
          expect(reviewHostLoginPlan(shown, target, false, new Map([[admin, 'BUILT_IN']]))).toBeUndefined();
          const plan = vi.fn(async () => ({ ok: false as const, error: 'Reached the creation preview.' }));
          const engine = { plan, apply: async () => { throw Error('A preview must not apply a login change.'); } };
          for (const malformed of [[], { kind: 'sql#instance' }, { kind: 'sql#usersList', items: [null] }]) {
            transport.mockResolvedValueOnce(Response.json(malformed));
            await expect(planHostLogins(target, 'synthetic', engine, false)).resolves.toMatchObject({ blocked: expect.any(String) });
            expect(plan).not.toHaveBeenCalled();
          }
          transport.mockResolvedValueOnce(Response.json({ kind: 'sql#usersList' }));
          await planHostLogins(target, 'synthetic', engine, false);
          expect(plan).toHaveBeenCalledOnce();
        }
        expect(reviewHostLoginPlan(shown, { ...target, host: { ...target.host, gcpProjectId: 'different' } }, step === 'delete', native)).toBeUndefined();
        if (step !== 'refresh') {
          const applied = await runTofu({ kind: 'apply', planFile: file }, runtime);
          expect(applied.exitCode, applied.stderr).toBe(0);
        }
      }
      expect(calls.sort()).toEqual(['create ' + worker, 'create ' + admin, 'delete ' + worker, 'delete ' + admin].sort());
      expect([...native]).toEqual([['app_a', 'BUILT_IN']]);
    } finally {
      transport.mockRestore();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 120_000);

  it.concurrent('supplies a write-only setup password at saved apply and leaves the installed login alone on the next plan', async () => {
    const project = 'demo-project', instance = 'hv-prod-db', region = 'us-central1';
    const generated = dedicatedDatabase({ projectId: project, region, database: { databaseName: 'app', instanceName: instance, setupLogin: true, wireServices: false } });
    // This fixture supplies an existing PostgreSQL instance. Exercise the generated login itself against the real Google provider.
    const { depends_on: _existingInstance, ...setup } = generated.resource.google_sql_user!.app_setup as Record<string, unknown>;
    let supplied: string | undefined;
    let inserts = 0;
    let missingPassword = false;
    const server = http.createServer(async (request, response) => {
      const pathname = new URL(request.url!, 'http://localhost').pathname;
      const reply = (body: unknown, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (pathname.endsWith('/users') && request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const user = JSON.parse(body) as { name?: string; password?: string; type?: string };
        if (user.name !== GCP_DATABASE_SETUP_LOGIN || (user.type !== undefined && user.type !== 'BUILT_IN') || !user.password) {
          missingPassword = !user.password;
          reply({ error: { code: 400, message: 'A built-in PostgreSQL login requires a password.' } }, 400);
          return;
        }
        inserts++;
        supplied = user.password;
        reply({ name: 'setup-operation', status: 'DONE' });
      } else if (request.method === 'GET' && pathname.endsWith('/instances/' + instance)) {
        reply({ project, name: instance, databaseVersion: 'POSTGRES_16', settings: { activationPolicy: 'ALWAYS' } });
      } else if (request.method === 'GET' && pathname.endsWith('/users')) {
        reply({ items: supplied ? [{ project, instance, name: GCP_DATABASE_SETUP_LOGIN, type: 'BUILT_IN' }] : [] });
      } else if (request.method === 'GET' && pathname.endsWith('/operations/setup-operation')) {
        reply({ name: 'setup-operation', status: 'DONE' });
      } else reply({}, 404);
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const config = { resource: { google_sql_user: { app_setup: setup } },
        provider: { google: [{ project, region, sql_custom_endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/sql/v1beta4/' }] } };
      const work = materializeWorkingDirectory({ parent: directory, requirements: gcpEngineBackend.providerRequirements,
        configuration: { resources: {}, files: { 'setup.tf.json': config } } });
      const initEnv: Record<string, string> = {};
      for (const key of ['TF_PLUGIN_CACHE_DIR', 'TF_CLI_CONFIG_FILE']) if (process.env[key]) initEnv[key] = process.env[key];
      const runtime = { binary, workingDirectory: work, redact: [], env: { ...initEnv, GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic', GCE_METADATA_HOST: '127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' } };
      const init = await runTofu({ kind: 'init' }, { ...runtime, env: initEnv });
      expect(init.exitCode, init.stderr).toBe(0);
      const planned = await runTofu({ kind: 'plan', out: 'approved.tfplan' }, runtime);
      expect(planned.exitCode, planned.stderr).toBe(2);
      const apply = await runTofu({ kind: 'apply', planFile: 'approved.tfplan' }, runtime);
      expect(missingPassword, 'The real Google provider sent a built-in PostgreSQL user without a password.').toBe(false);
      expect(apply.exitCode).toBe(0);
      expect(inserts).toBe(1);
      expect((supplied?.length ?? 0) >= 32).toBe(true);
      const shown = await runTofu({ kind: 'show-plan', planFile: 'approved.tfplan' }, runtime);
      expect(shown.exitCode).toBe(0);
      const document = JSON.parse(shown.stdout);
      expect(reviewDedicatedSetupLogin(document, { projectId: project, instanceName: instance })).toBe('create');
      const installed = await runTofu({ kind: 'show-state' }, runtime);
      expect(installed.exitCode).toBe(0);
      expect(matchesDedicatedSetupLogin(JSON.parse(installed.stdout).values.root_module.resources[0].values, { projectId: project, instanceName: instance })).toBe(true);
      // Check the saved plan's underlying files as well as the rendered JSON (write-only values must appear in neither).
      const archive = await execFileAsync('unzip', ['-p', path.join(work, 'approved.tfplan')], { encoding: 'buffer' });
      expect(archive.stdout.includes(Buffer.from(supplied!))).toBe(false);
      const contents = [installed.stdout, JSON.stringify(config), fs.readFileSync(path.join(work, 'terraform.tfstate'), 'utf8'), shown.stdout, apply.stdout, apply.stderr, planned.stdout, planned.stderr];
      expect(contents.some(content => content.includes(supplied!))).toBe(false);
      const again = await runTofu({ kind: 'plan', out: 'again.tfplan' }, runtime);
      expect(again.exitCode, again.stderr).toBe(0);
      const retained = await runTofu({ kind: 'show-plan', planFile: 'again.tfplan' }, runtime);
      expect(reviewDedicatedSetupLogin(JSON.parse(retained.stdout), { projectId: project, instanceName: instance })).toBe('present');
      expect(inserts).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 300_000);

  it.concurrent('reviews the backup tier and switch returned by the real Google provider before approving an existing instance', async () => {
    const name = 'existing-production-db';
    const project = 'demo-project';
    const region = 'us-central1';
    const id = `projects/${project}/instances/${name}`;
    let backupTier = 'STANDARD';
    const retainedFlags = [{ name: 'log_connections', value: 'on' }];
    let enabled = false;
    const ownerLabels: Record<string, string> = { 'managed-by': 'hypervibe', 'hv-environment': 'env-1' };
    const scope = { projectId: project, region, environmentId: 'env-1' };
    const server = http.createServer((request, response) => {
      if (request.method !== 'GET' || !new URL(request.url!, 'http://localhost').pathname.endsWith(`/${id}`)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        name, project, region, connectionName: `${project}:${region}:${name}`, databaseVersion: 'POSTGRES_16', instanceType: 'CLOUD_SQL_INSTANCE', state: 'RUNNABLE',
        settings: { tier: 'db-custom-1-3840', edition: 'ENTERPRISE', availabilityType: enabled ? 'REGIONAL' : 'ZONAL', deletionProtectionEnabled: false,
          ipConfiguration: { ipv4Enabled: true }, userLabels: ownerLabels,
          databaseFlags: retainedFlags, dataApiAccess: 'DISALLOW_DATA_API', activationPolicy: 'ALWAYS', pricingPlan: 'PER_USE', storageAutoResize: true,
          retainBackupsOnDelete: true, finalBackupConfig: { enabled: true, retentionDays: 30 },
          backupConfiguration: { enabled, backupTier, startTime: '04:00', location: 'us-east4', pointInTimeRecoveryEnabled: enabled,
            transactionLogRetentionDays: 5, backupRetentionSettings: { retainedBackups: 30, retentionUnit: 'COUNT' } } },
      }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const work = materializeWorkingDirectory({ parent: directory, requirements: gcpEngineBackend.providerRequirements, configuration: { resources: {}, files: {
        'database.tf.json': { resource: { google_sql_database_instance: { db: gcpInstance(undefined, true) } } },
        'provider.tf.json': { provider: { google: [{ project, region, sql_custom_endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/sql/v1beta4/` }] } },
      } } });
      fs.writeFileSync(path.join(work, 'terraform.tfstate'), JSON.stringify({ version: 4, serial: 1, resources: [{ mode: 'managed', type: 'google_sql_database_instance', name: 'db',
        provider: 'provider["registry.opentofu.org/hashicorp/google"]', instances: [{ schema_version: 0, attributes: { id, project, name, region, deletion_protection: false } }] }] }));
      const initEnv: Record<string, string> = {};
      for (const key of ['TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR']) if (process.env[key]) initEnv[key] = process.env[key];
      const options = { binary, workingDirectory: work, redact: [], timeoutMs: 300_000 };
      const init = await runTofu({ kind: 'init' }, { ...options, env: initEnv });
      expect(init.exitCode, init.stderr).toBe(0);
      const env = { GOOGLE_OAUTH_ACCESS_TOKEN: 'synthetic', GCE_METADATA_HOST: '127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' };
      const segment = { id: 'opentofu:database', engine: 'opentofu' as const, planDigest: 'p', configurationDigest: 'c', engineVersion: '1.13.9', providerVersions: {} };
      const planDocument = async () => {
        const plan = await runTofu({ kind: 'plan', out: 'test.tfplan' }, { ...options, env });
        expect([0, 2], plan.stderr || plan.stdout).toContain(plan.exitCode);
        const shown = await runTofu({ kind: 'show-plan', planFile: 'test.tfplan' }, { ...options, env });
        expect(shown.exitCode, shown.stderr).toBe(0);
        return JSON.parse(shown.stdout);
      };
      for (const [tier, wasEnabled] of [['STANDARD', false], ['STANDARD', true], ['ENHANCED', false], ['', false]] as const) {
        backupTier = tier;
        enabled = wasEnabled;
        const document = await planDocument();
        const review = reviewDedicatedBackupPlan(document, name, scope);
        if (tier !== 'STANDARD') {
          expect(review).toEqual({ blocked: expect.stringMatching(/could not confirm the standard backup tier/i) });
          continue;
        }
        const { before, after, actions } = document.resource_changes[0].change;
        expect(review).toEqual({ instance: 'existing' });
        if (!wasEnabled) {
          expect(actions).toEqual(['update']);
          const translated = translateEnginePlan({ provider: 'gcp', configuration: gcpConfiguration(undefined, true), segment, parsed: parseEnginePlan(JSON.stringify(document)) });
          expect(translated.actions).toMatchObject([{ id: 'database:postgres', billable: true, requiresConfirm: true,
            diff: expect.arrayContaining([{ field: 'google_sql_database_instance.settings.0.backup_configuration.0.enabled' }]) }]);
        }
        expect(after.settings[0].backup_configuration[0]).toEqual({ ...before.settings[0].backup_configuration[0], enabled: true });
        expect(after.settings[0].tier).toBe('db-custom-1-3840');
        expect(after.deletion_protection).toBe(false);
        expect(after.settings[0].deletion_protection_enabled).toBe(false);
        expect(after.settings[0].retain_backups_on_delete).toBe(true);
        expect(after.settings[0].final_backup_config).toEqual(before.settings[0].final_backup_config);
        expect(after.settings[0].availability_type).toBe(before.settings[0].availability_type);
        for (const wrong of [{ projectId: 'other-project' }, { region: 'europe-west1' }, { environmentId: 'other-env' }]) {
          expect(reviewDedicatedBackupPlan(document, name, { ...scope, ...wrong })).toEqual({ blocked: expect.stringMatching(/ownership|verify/i) });
        }
      }
      // This owner step may change exactly the Data API and the IAM authentication flag.
      backupTier = 'STANDARD';
      enabled = true;
      const flags = [{ name: 'cloudsql.iam_authentication', value: 'on' }, ...retainedFlags];
      const db = gcpInstance(undefined, true);
      db.settings[0].database_flags = flags;
      db.settings[0].data_api_access = 'ALLOW_DATA_API';
      fs.writeFileSync(path.join(work, 'database.tf.json'), JSON.stringify({ resource: { google_sql_database_instance: { db } } }));
      const seeded = JSON.parse(fs.readFileSync(path.join(work, 'terraform.tfstate'), 'utf8'));
      seeded.resources[0].instances[0].attributes.id = name;
      fs.writeFileSync(path.join(work, 'terraform.tfstate'), JSON.stringify(seeded));
      const settingsPlan = await planDocument();
      const workerChange = settingsPlan.resource_changes[0].change;
      expect(workerChange.actions).toEqual(['update']);
      expect(reviewHostWorkerSettings(settingsPlan, { ...scope, instanceName: name }, flags), JSON.stringify(workerChange)).toBe(true);
      workerChange.after.settings[0].tier = 'db-custom-8-30720';
      expect(reviewHostWorkerSettings(settingsPlan, { ...scope, instanceName: name }, flags)).toBe(false);
      // State was lost after a create. An import may carry an update in OpenTofu JSON, yet the public translator
      // represents it as adoption. Require an actual import-only plan, then review enabling backups separately.
      backupTier = 'STANDARD';
      enabled = false;
      const adopt = gcpConfiguration(undefined, true, true);
      fs.writeFileSync(path.join(work, 'terraform.tfstate'), JSON.stringify({ version: 4, serial: 1, resources: [] }));
      fs.writeFileSync(path.join(work, 'imports.tf.json'), JSON.stringify(adopt.files['imports.tf.json']));
      fs.writeFileSync(path.join(work, 'database.tf.json'), JSON.stringify({ resource: { google_sql_database_instance: { db: gcpInstance(undefined, true, true) } } }));
      const imported = await planDocument();
      const change = imported.resource_changes[0].change;
      expect(change.importing).toMatchObject({ id });
      expect(change.actions).toEqual(['no-op']);
      expect(change.after.settings[0].backup_configuration[0].enabled).toBe(false);
      expect(reviewDedicatedBackupPlan(imported, name, scope)).toEqual({ instance: 'adopt' });
      const translated = translateEnginePlan({ provider: 'gcp', configuration: adopt, segment, parsed: parseEnginePlan(JSON.stringify(imported)) });
      expect(translated.actions).toMatchObject([{ id: 'database:postgres', requiresConfirm: true, metadata: { engineAdopt: true } }]);
      ownerLabels['hv-shared-database'] = 'demo';
      expect(reviewDedicatedBackupPlan(await planDocument(), name, scope)).toEqual({ blocked: expect.stringMatching(/ownership|verify/i) });
      fs.writeFileSync(path.join(work, 'imports.tf.json'), '{}');
      fs.writeFileSync(path.join(work, 'database.tf.json'), JSON.stringify({ resource: { google_sql_database_instance: { db: gcpInstance(undefined, true) } } }));
      const fresh = await planDocument();
      expect(reviewDedicatedBackupPlan(fresh, name, scope)).toEqual({ instance: 'create' });
      const creating = fresh.resource_changes[0].change.after;
      expect(creating.settings[0].tier).toBe('db-f1-micro');
      expect(creating.deletion_protection).toBe(true);
      expect(creating.settings[0].deletion_protection_enabled).toBe(true);
      // A same-name SQL server from another owner cannot be used to make a copy.
      fs.writeFileSync(path.join(work, 'database.tf.json'), '{}');
      const copy: EngineConfiguration = { files: {}, resources: {} };
      addGoogleRecoveryCopy(copy, { source: project + ':' + region + ':' + name, database: 'app', point: { at: '2026-05-01T12:30:00Z' },
        owner: { tag: 'hv-environment', value: 'env-1' } });
      fs.writeFileSync(path.join(work, 'restore-copy.tf.json'), JSON.stringify(copy.files['restore-copy.tf.json']));
      enabled = true;
      delete ownerLabels['hv-shared-database'];
      const restored = await planDocument();
      expect(restored.resource_changes.find((r: { address: string }) => r.address === 'google_sql_database_instance.restore_copy')?.change.actions).toEqual(['create']);
      expect(restored.resource_changes.find((r: { address: string }) => r.address === 'google_sql_database_instance.restore_copy')?.change.after.settings[0].connector_enforcement).toBe('REQUIRED');
      ownerLabels['hv-environment'] = 'other';
      const wrongSource = await runTofu({ kind: 'plan', out: 'foreign.tfplan' }, { ...options, env });
      expect(wrongSource.exitCode).toBe(1);
      expect(wrongSource.stderr).toMatch(/source database/i);

    } finally {
      server.close();
    }
  }, 300_000);

  it.concurrent('blocks an explicitly chosen Enterprise-only size for an existing Enterprise Plus database', async () => {
    const instance = gcpInstance('medium');
    const backup = instance.settings[0].backup_configuration[0];
    // Seed an independently specified existing database; the second run uses the
    // exact ordinary defaults emitted above, through the same resource address.
    backup.backup_retention_settings[0].retained_backups = `\${var.seed ? 30 : ${backup.backup_retention_settings[0].retained_backups}}`;
    backup.transaction_log_retention_days = `\${var.seed ? 14 : ${backup.transaction_log_retention_days}}`;
    instance.settings[0].edition = `\${var.seed ? "ENTERPRISE_PLUS" : ${JSON.stringify(instance.settings[0].edition)}}`;
    // Seed a valid Plus instance; the ordinary branch keeps the compiler's real
    // db-custom size, which cannot be used with the retained Plus edition.
    instance.settings[0].tier = `\${var.seed ? "db-perf-optimized-N-2" : ${JSON.stringify(instance.settings[0].tier)}}`;
    await checkPlan('google', gcpEngineBackend, { google_sql_database_instance: { db: instance } }, '', `
  assert {
    condition = google_sql_database_instance.db.settings[0].backup_configuration[0].backup_retention_settings[0].retained_backups == 14
    error_message = "A new database still receives its reviewed creation default."
  }
`, {}, true);
  }, 300_000);

  it.concurrent('preserves 30 existing Cloud SQL backups while allowing a supported Enterprise resize', async () => {
    const instance = gcpInstance('medium');
    const backup = instance.settings[0].backup_configuration[0];
    backup.backup_retention_settings[0].retained_backups = `\${var.seed ? 30 : ${backup.backup_retention_settings[0].retained_backups}}`;
    instance.settings[0].tier = `\${var.seed ? "db-custom-1-3840" : ${JSON.stringify(instance.settings[0].tier)}}`;
    await checkPlan('google', gcpEngineBackend, { google_sql_database_instance: { db: instance } }, `
  assert {
    condition = google_sql_database_instance.db.settings[0].backup_configuration[0].backup_retention_settings[0].retained_backups == 30
    error_message = "A supported resize must preserve all 30 retained backups."
  }
  assert {
    condition = google_sql_database_instance.db.settings[0].tier == "db-custom-2-7680"
    error_message = "Backup preservation must not disable supported database sizing."
  }
`);
  }, 300_000);

  it.concurrent('does not replace unreported Cloud SQL retention fields with environment defaults', async () => {
    const instance = gcpInstance();
    const backup = instance.settings[0].backup_configuration[0];
    const retentionSettings = backup.backup_retention_settings[0];
    delete backup.backup_retention_settings;
    backup.dynamic = { backup_retention_settings: {
      for_each: '${var.seed ? [] : [1]}', content: retentionSettings,
    } };
    backup.transaction_log_retention_days = `\${var.seed ? null : ${backup.transaction_log_retention_days}}`;
    await checkPlan('google', gcpEngineBackend, { google_sql_database_instance: { db: instance } }, `
  assert {
    condition = length(google_sql_database_instance.db.settings[0].backup_configuration[0].backup_retention_settings) == 0
    error_message = "Missing retention evidence must not authorize imposing a default."
  }
  assert {
    condition = google_sql_database_instance.db.settings[0].backup_configuration[0].transaction_log_retention_days == var.previous.transaction_log_retention_days
    error_message = "Missing PITR evidence must not authorize imposing a default."
  }
`, '', { backup_policy: { value: '${google_sql_database_instance.db.settings[0].backup_configuration[0]}' } });
  }, 300_000);

  it.concurrent('keeps existing AWS cluster backup retention', async () => {
    const configuration = buildAwsSharedConfiguration({ accountId: '111122223333', region: 'us-west-2', prefix: 'hv-app-shared',
      environmentId: 'shared-testing', database: { engineVersion: '18.6', minCapacity: 0, maxCapacity: 2 } });
    const database = configuration.files['database.tf.json'] as { resource: { aws_rds_cluster: { postgres: Record<string, unknown> } } };
    const cluster = structuredClone(database.resource.aws_rds_cluster.postgres);
    // Replace unrelated graph references with synthetic existing identifiers.
    cluster.db_subnet_group_name = 'existing-subnets';
    cluster.vpc_security_group_ids = ['sg-0123456789abcdef0'];
    cluster.db_cluster_parameter_group_name = 'existing-parameters';
    cluster.backup_retention_period = `\${var.seed ? 30 : ${cluster.backup_retention_period}}`;
    await checkPlan('aws', awsEngineBackend, { aws_rds_cluster: { postgres: cluster } }, `
  assert {
    condition = aws_rds_cluster.postgres.backup_retention_period == 30
    error_message = "Ordinary AWS plans must preserve the existing retention window."
  }
`, `
  assert {
    condition = aws_rds_cluster.postgres.engine == "aurora-postgresql" && aws_rds_cluster.postgres.backup_retention_period == 1
    error_message = "A new managed cluster must use native Aurora backups."
  }
`);
  }, 300_000);

  it.concurrent('keeps existing Azure retention and redundant backups', async () => {
    const configuration = buildAzureSharedConfiguration(fullSharedInput);
    const database = configuration.files['database.tf.json'] as { resource: { azurerm_postgresql_flexible_server: { postgres: Record<string, unknown> } } };
    const server = structuredClone(database.resource.azurerm_postgresql_flexible_server.postgres);
    // A synthetic write-only password replaces only the unrelated ephemeral generator.
    server.administrator_password_wo = 'Synthetic-password-for-mocked-provider-123';
    server.backup_retention_days = `\${var.seed ? 30 : ${server.backup_retention_days}}`;
    server.geo_redundant_backup_enabled = `\${var.seed ? true : ${server.geo_redundant_backup_enabled}}`;
    await checkPlan('azurerm', azureEngineBackend, { azurerm_postgresql_flexible_server: { postgres: server } }, `
  assert {
    condition = azurerm_postgresql_flexible_server.postgres.backup_retention_days == 30
    error_message = "Ordinary Azure plans must preserve the existing retention window."
  }
  assert {
    condition = azurerm_postgresql_flexible_server.postgres.geo_redundant_backup_enabled
    error_message = "Ordinary Azure plans must preserve geo-redundant backups."
  }
`, `
  assert {
    condition = azurerm_postgresql_flexible_server.postgres.backup_retention_days == 7
    error_message = "A new Flexible Server must retain seven days of native backups."
  }
`);
  }, 300_000);
});
