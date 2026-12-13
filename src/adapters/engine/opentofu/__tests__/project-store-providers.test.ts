import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { googleProjectStateApiConfiguration, googleProjectStoreConfiguration, googleProjectStoreFromState } from '../../../providers/gcp/tofu/gcp-project-state.js';
import { awsProjectStoreConfiguration, awsProjectStoreFromState } from '../../../providers/aws/tofu/aws-project-state.js';
import { azureProjectStoreConfiguration, azureProjectStoreFromState } from '../../../providers/azure/tofu/azure-project-state.js';
import { azureEngineAuthentication, azureEngineBackend } from '../../../providers/azure/tofu/azure-engine.backend.js';
import { awsEngineBackend } from '../../../providers/aws/tofu/aws-engine.backend.js';
import { gcpEngineBackend } from '../../../providers/gcp/tofu/gcp-engine.backend.js';
import type { EngineConfiguration, InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import { ensureEngineBinary } from '../install.js';
import { engineProcessEnv, runTofu } from '../runner.js';
import { materializeWorkingDirectory } from '../workspace.js';

const directory = mkdtempSync(join(tmpdir(), 'hv-state-store-schema-'));
let binary: string;
beforeAll(async () => {
  const installed = await ensureEngineBinary();
  if (!installed.ok) throw new Error(installed.error);
  binary = installed.binary;
}, 300_000);
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const bucket = 'hv-state-' + 'a'.repeat(24);
const google = { provider: 'gcp' as const, project: 'fixture-project', region: 'us-central1', bucket };
const email = 'deploy@fixture-project.iam.gserviceaccount.com', number = '1234567890';
const awsAccount = '123456789012', awsRegion = 'us-east-1', name = 'hv-manage-' + 'a'.repeat(24),
  role = `arn:aws:iam::${awsAccount}:role/hypervibe/management/${name}`;
const keyId = '01234567-89ab-4def-9123-456789abcdef', keyArn = `arn:aws:kms:${awsRegion}:${awsAccount}:key/${keyId}`;
const azure = { provider: 'azure' as const, resourceGroup: 'hv-fixture', account: 'hvst' + 'a'.repeat(20), vault: 'hv-st-' + 'a'.repeat(18),
  tenant: '11111111-1111-4111-8111-111111111111', subscription: '22222222-2222-4222-8222-222222222222' };
const principal = '33333333-3333-4333-8333-333333333333';
type Values = Record<string, unknown>;
type State = { values: { root_module: { resources: Array<{ address: string; values: Values }> } } };

/** Run real provider schemas without any account or network mutation. The mock
 * supplies server-allocated native IDs, not the relationships or grant rules. */
async function applied(provider: string, backend: InfrastructureEngineBackend, config: EngineConfiguration, computed: Record<string, Values>, processEnv: Record<string, string> = {}): Promise<State> {
  const requirements = { [provider]: backend.providerRequirements[provider]! };
  const work = materializeWorkingDirectory({ parent: directory, requirements, configuration: config });
  const overrides = Object.entries(computed).map(([address, fields]) =>
    'override_resource {\n  target = ' + address + '\n  values = ' + JSON.stringify(fields) + '\n}').join('\n');
  writeFileSync(join(work, 'state.tftest.hcl'), 'mock_provider "' + provider + '" {}\n' + overrides + '\nrun "store" { command = apply }\n');
  const env: Record<string, string> = { ...processEnv };
  for (const key of ['TF_PLUGIN_CACHE_DIR','TF_CLI_CONFIG_FILE']) if (process.env[key]) env[key] = process.env[key];
  const options = { binary, workingDirectory: work, env, redact: [], timeoutMs: 300_000 };
  for (const kind of ['init','validate'] as const) {
    const result = await runTofu({ kind }, options);
    expect(result.exitCode, result.stderr || result.stdout).toBe(0);
  }
  const run = await promisify(execFile)(binary, ['test','-json','-verbose'], { cwd: work, env: engineProcessEnv(env), maxBuffer: 8 * 1024 * 1024 })
    .catch((failure: { stdout: string }) => { throw new Error(failure.stdout.split('\n').filter(line => line.includes('"diagnostic"')).join('\n').slice(0, 4000)); });
  const events = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  return events.find(event => event.type === 'test_state').test_state;
}

it.concurrent('validates the isolated Google API stage and the tagged state-only grants with the pinned Google provider', async () => {
  const api = googleProjectStateApiConfiguration(google);
  expect(Object.keys(api.resources)).toEqual(['google_project_service.kms']);
  const apiState = await applied('google', gcpEngineBackend, api, {});
  expect(apiState.values.root_module.resources).toMatchObject([{ address: 'google_project_service.kms',
    values: { project: google.project, service: 'cloudkms.googleapis.com', disable_on_destroy: false } }]);
  const config = googleProjectStoreConfiguration(google, email, number);
  const ring = 'projects/fixture-project/locations/us-central1/keyRings/' + bucket;
  const state = await applied('google', gcpEngineBackend, config, {
    'google_storage_bucket.state': { id: bucket, project_number: Number(number) },
    'google_kms_key_ring.state': { id: ring }, 'google_kms_crypto_key.state': { id: ring + '/cryptoKeys/engine' },
    'google_tags_tag_key.state': { id: 'tagKeys/123' }, 'google_tags_tag_value.state': { id: 'tagValues/456' },
  });
  expect(googleProjectStoreFromState(google, state, email, number)).toEqual(google);
  const policy = state.values.root_module.resources.find(r => r.address === 'google_iam_deny_policy.state')!.values;
  expect(policy.rules).toMatchObject([{ deny_rule: [{ exception_principals: ['principal://iam.googleapis.com/projects/-/serviceAccounts/' + email],
    denied_permissions: expect.arrayContaining(['storage.googleapis.com/objects.delete']), denial_condition: [{ expression: "resource.matchTagId('tagKeys/123', 'tagValues/456')" }] }] }]);
  policy.rules = [];
  expect(() => googleProjectStoreFromState(google, state, email, number)).toThrow(/verified/);
}, 600_000);

it.concurrent('validates the AWS store and restricts state and key material to its project role', async () => {
  const config = awsProjectStoreConfiguration(awsAccount, awsRegion, bucket);
  // GitHub can assume the legacy deploy role. It must not be the principal for state.
  const document = config.files['project-state.tf.json'] as { resource: Record<string, Record<string, Values>> };
  expect(document.resource.aws_iam_role?.management?.path).toBe('/hypervibe/management/');
  const state = await applied('aws', awsEngineBackend, config, {
    'aws_iam_role.management': { id: name, arn: role },
    'aws_s3_bucket.state': { id: bucket, arn: 'arn:aws:s3:::' + bucket, region: awsRegion },
    'aws_kms_key.state': { id: keyId, key_id: keyId, arn: keyArn },
  });
  expect(awsProjectStoreFromState(awsAccount, awsRegion, bucket, state)).toEqual({ provider: 'aws', account: awsAccount, region: awsRegion, bucket, key: keyArn });
  const key = state.values.root_module.resources.find(r => r.address === 'aws_kms_key.state')!.values;
  expect(JSON.parse(String(key.policy)).Statement).toContainEqual(expect.objectContaining({ Effect: 'Deny', Action: expect.arrayContaining(['kms:Decrypt']),
    Condition: { ArnNotEquals: { 'aws:PrincipalArn': role } } }));
  const iam = state.values.root_module.resources.find(r => r.address === 'aws_iam_role.management')!.values;
  const operatorTrust = JSON.parse(String(iam.assume_role_policy)).Statement;
  expect(operatorTrust).toEqual([{ Sid: 'AuthorizedOperators', Effect: 'Allow', Principal: { AWS: `arn:aws:iam::${awsAccount}:root` }, Action: 'sts:AssumeRole',
    Condition: { ArnLike: { 'aws:PrincipalArn': [`arn:aws:iam::${awsAccount}:user/*`,
      `arn:aws:iam::${awsAccount}:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_*`, `arn:aws:iam::${awsAccount}:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_*`] },
      ArnNotEquals: { 'aws:PrincipalArn': `arn:aws:iam::${awsAccount}:user/hypervibe/hypervibe-local` } } }]);
  const policy = state.values.root_module.resources.find(r => r.address === 'aws_s3_bucket_policy.state')!.values;
  for (const [service, document] of [['s3', policy], ['kms', key]] as const) {
    const guard = JSON.parse(String(document.policy)).Statement.find((s: { Sid: string }) => s.Sid === 'ExcludeWorkloadControl');
    // These native explicit denies override the legacy deploy role's identity grants (including s3:*).
    expect(guard).toMatchObject({ Effect: 'Deny', Principal: '*', Action: service + ':*',
      Resource: service === 's3' ? [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`] : '*',
      Condition: { ArnNotLike: { 'aws:PrincipalArn': [`arn:aws:iam::${awsAccount}:root`, ...operatorTrust[0].Condition.ArnLike['aws:PrincipalArn'], role] } } });
  }
  expect(JSON.parse(String(policy.policy)).Statement).toContainEqual(expect.objectContaining({ Effect: 'Deny', Action: 's3:*', Resource: `arn:aws:s3:::${bucket}/*`,
    Condition: { ArnNotEquals: { 'aws:PrincipalArn': role } } }));
  const granted = iam.assume_role_policy;
  iam.assume_role_policy = JSON.stringify({ Version: '2012-10-17', Statement: [...operatorTrust, { Effect: 'Allow', Action: 'sts:AssumeRoleWithWebIdentity', Principal: '*' }] });
  expect(() => awsProjectStoreFromState(awsAccount, awsRegion, bucket, state)).toThrow(/verified/);
  iam.assume_role_policy = granted;
  key.arn = String(key.arn).replace(awsAccount, '999999999999');
  expect(() => awsProjectStoreFromState(awsAccount, awsRegion, bucket, state)).toThrow(/verified/);
}, 600_000);

it.concurrent('validates a private Azure container and a separate purge-protected RSA key for the operator identity', async () => {
  const root = '/subscriptions/' + azure.subscription + '/resourceGroups/' + ('hv-state-' + 'a'.repeat(20)) + '/providers/';
  const account = root + 'Microsoft.Storage/storageAccounts/' + azure.account;
  const vault = root + 'Microsoft.KeyVault/vaults/' + azure.vault;
  const state = await applied('azurerm', azureEngineBackend, azureProjectStoreConfiguration(azure, 'eastus', principal), {
    'azurerm_storage_account.state': { id: account }, 'azurerm_storage_container.state': { id: account + '/blobServices/default/containers/engine' },
    'azurerm_key_vault.state': { id: vault },
    'azurerm_key_vault_key.state': { id: 'https://' + azure.vault + '.vault.azure.net/keys/engine/' + 'c'.repeat(32) },
  });
  expect(azureProjectStoreFromState(azure, state, principal)).toEqual(azure);
  const storage = state.values.root_module.resources.find(r => r.address === 'azurerm_storage_account.state')!.values;
  storage.shared_access_key_enabled = true;
  expect(() => azureProjectStoreFromState(azure, state, principal)).toThrow(/verified/);
}, 600_000);

it.concurrent('accepts ephemeral workload credentials with the pinned Azure provider and keeps them out of state', async () => {
  const app = { tenantId: azure.tenant, subscriptionId: azure.subscription, clientId: '55555555-5555-4555-8555-555555555555',
    deployPrincipalId: principal, clientSecret: 'fixture-release-secret', clientSecretExpiresAt: '2099-01-01T00:00:00Z', location: 'eastus', resourceGroup: azure.resourceGroup };
  const group = 'hv-state-' + 'a'.repeat(20);
  const state = { resourceGroup: group, clientId: '66666666-6666-4666-8666-666666666666', principalId: '77777777-7777-4777-8777-777777777777',
    clientSecret: 'fixture-state-secret', clientSecretExpiresAt: app.clientSecretExpiresAt };
  const auth = azureEngineAuthentication({ ...app, projectStateAccess: state });
  const generated = { files: { 'provider.tf.json': { provider: { azurerm: [{ features: [{}], subscription_id: azure.subscription, resource_provider_registrations: 'none' }] },
    resource: { azurerm_resource_group: { example: { name: 'hv-example', location: 'eastus' } } } } }, resources: {} };
  const session = auth.projectSession!({ azurerm: { resource_group_name: group } }, generated);
  expect(session.env).toMatchObject({ ARM_CLIENT_SECRET: state.clientSecret, TF_VAR_hv_workload_secret: app.clientSecret });
  expect(JSON.stringify(session.configuration)).not.toMatch(/fixture-(release|state)-secret/);
  const result = await applied('azurerm', azureEngineBackend, session.configuration, {}, { ...auth.env, ...session.env });
  expect(result.values.root_module.resources[0]?.address).toBe('azurerm_resource_group.example');
  expect(JSON.stringify(result)).not.toMatch(/fixture-(release|state)-secret/);
}, 600_000);
