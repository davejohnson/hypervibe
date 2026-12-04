import { describe, expect, it } from 'vitest';
import { buildAwsConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { buildAzureEnvironmentConfiguration } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { awsEngineProblems, buildAwsEngineInput } from '../infrastructure-engine-aws.js';
import { azureEngineLayout, azureEngineProblems, buildAzureEngineInput } from '../infrastructure-engine-azure.js';
import { engineOutsideKeys } from '../engine-secrets.js';

const providers = ['aws', 'azure'] as const;
type Provider = typeof providers[number];

function specFor(provider: Provider, webAlias = 'APP_DB') {
  return projectSpecSchema.parse({ version: 1, project: 'demo', environments: { staging: {
    hosting: { provider }, database: { provider: provider === 'aws' ? 'rds' : 'azure-postgres' },
    services: {
      web: { databaseEnvAliases: { [webAlias]: 'DATABASE_URL' } },
      internal: { public: false, databaseEnvAliases: { PRIVATE_DB: 'DATABASE_URL' } },
      worker: { workloadKind: 'worker', startCommand: 'app work', databaseEnvAliases: { WORKER_DB: 'DIRECT_URL' } },
      nightly: { workloadKind: 'cron', cronSchedule: '0 3 * * *', startCommand: 'app daily', databaseEnvAliases: { APP_DB: 'DIRECT_URL' } },
      other: { workloadKind: 'worker', startCommand: 'app listen' },
    },
    storage: { files: { type: 'bucket', provider: provider === 'aws' ? 's3' : 'azureblob', region: provider === 'aws' ? 'us-west-2' : 'eastus2', injectInto: ['web'] } },
  } }, secrets: { WORKER_TOKEN: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', environments: ['staging'], services: ['worker'] } } });
}

const accountId = '111122223333';
const region = 'us-west-2';
const environment = { id: 'env-123', platformBindings: {} };
const parameterPath = '/hypervibe/env-123/';

function render(provider: Provider, credential: boolean, spec = specFor(provider)) {
  // Previous migrations recorded alias names as ordinary outside credentials.
  const imported = engineOutsideKeys(spec, 'staging', ['WORKER_DB', 'PARTNER_TOKEN']);
  const extra = { image: 'registry.example/app:one', secretKeys: [...imported, ...Object.keys(spec.secrets), ...(credential ? ['DATABASE_URL'] : [])] };
  if (provider === 'aws') {
    const context = { connection: { accountId, region }, prefix: 'hv-demo', environment, parameterPath, database: { name: 'app' }, shared: { clusterArn: 'aurora' } };
    const files = buildAwsConfiguration(buildAwsEngineInput(spec, 'staging', context as never, extra)).files;
    expect(JSON.stringify(files)).not.toContain(parameterPath + 'WORKER_DB');
    const tasks = (files['tasks.tf.json'] as any).resource;
    const result: Record<string, Record<string, string>> = {};
    for (const [name, task] of Object.entries<any>(tasks.aws_ecs_task_definition)) {
      const secrets: Array<{ name: string; valueFrom: string }> = JSON.parse(task.container_definitions)[0].secrets;
      result[name] = Object.fromEntries(secrets.map(secret => [secret.name, secret.valueFrom]));
      expect(secrets.length).toBe(Object.keys(result[name]!).length);
    }
    const web: Array<{ name: string; value_from: string }> = tasks.aws_ecs_express_gateway_service.web.primary_container[0].secret;
    result.web = Object.fromEntries(web.map(secret => [secret.name, secret.value_from]));
    expect(web.length).toBe(Object.keys(result.web).length);
    return result;
  }
  const connection = { tenantId: '11111111-2222-3333-4444-555555555555', subscriptionId: '66666666-7777-8888-9999-000000000000', resourceGroup: 'hv-demo', location: 'eastus2' };
  const context = { ...azureEngineLayout({ id: 'project', name: 'demo' }, 'staging', environment.id, connection), connection, environment };
  const files = buildAzureEnvironmentConfiguration(buildAzureEngineInput(spec, 'staging', context as never, extra)).files;
  expect(JSON.stringify(files)).not.toContain('/secrets/staging--worker-db');
  const workloads = { ...(files['apps.tf.json'] as any).resource.azurerm_container_app, ...(files['jobs.tf.json'] as any).resource.azurerm_container_app_job };
  return Object.fromEntries(Object.entries<any>(workloads).map(([name, workload]) => {
    const refs: Array<{ name: string; secret_name: string }> = workload.template[0].container[0].env.filter((v: { secret_name?: string }) => v.secret_name);
    const secrets = Object.fromEntries(workload.secret.map((s: { name: string; key_vault_secret_id: string }) => [s.name, s.key_vault_secret_id]));
    expect(refs.length).toBe(new Set(refs.map(ref => ref.name)).size);
    return [name, Object.fromEntries(refs.map(ref => [ref.name, secrets[ref.secret_name]]))];
  }));
}

describe.each(providers)('%s generated database environment', provider => {
  it.each([true, false])('wires only the declaring containers when a managed credential is included (%s)', credential => {
    const bindings = render(provider, credential);
    const target = provider === 'aws' ? 'arn:aws:ssm:' + region + ':' + accountId + ':parameter' + parameterPath + 'DATABASE_URL' : expect.stringMatching(/\/secrets\/staging--database-url$/);
    const shared = { PARTNER_TOKEN: expect.any(String), ...(credential ? { DATABASE_URL: target } : {}) };
    expect(bindings).toEqual({
      web: { ...shared, ...(credential && { APP_DB: target }) },
      internal: { ...shared, ...(credential && { PRIVATE_DB: target }) },
      worker: { ...shared, WORKER_TOKEN: expect.any(String), ...(credential && { WORKER_DB: target }) },
      nightly: { ...shared, ...(credential && { APP_DB: target }) },
      other: shared,
    });
  });

  it('keeps a worker’s own DIRECT_URL separate from the managed login used by a web alias', () => {
    const spec = specFor(provider);
    const { web, worker } = spec.environments.staging!.services;
    web!.databaseEnvAliases = { APP_DB: 'DIRECT_URL' };
    worker!.databaseEnvAliases = { WORKER_DB: 'DATABASE_URL' };
    spec.secrets.DIRECT_URL = { ...spec.secrets.WORKER_TOKEN!, services: ['worker'] };
    const problems = provider === 'aws' ? awsEngineProblems : azureEngineProblems;
    expect(problems(spec, 'staging')).toEqual([]);
    const bindings = render(provider, true, spec);
    expect(bindings.web!.APP_DB).toEqual(bindings.web!.DATABASE_URL);
    expect(bindings.web!.DIRECT_URL).toBeUndefined();
    expect(bindings.worker!.DIRECT_URL).toMatch(provider === 'aws' ? /\/DIRECT_URL$/ : /--direct-url$/);
    spec.secrets.DIRECT_URL.services = ['worker', 'web'];
    expect(problems(spec, 'staging').join(' ')).toMatch(/web.*DIRECT_URL/);
  });

  it('refuses a second configured source and accepts the spec after it is removed', () => {
    const spec = specFor(provider);
    const problems = provider === 'aws' ? awsEngineProblems : azureEngineProblems;
    const vars = spec.environments.staging!.envVars;
    vars.DIRECT_URL = 'unmanaged';
    expect(problems(spec, 'staging').join(' ')).toMatch(/worker.*DIRECT_URL/);
    delete vars.DIRECT_URL;
    expect(problems(spec, 'staging')).toEqual([]);
  });

  it.each(['NPM_TOKEN', 'PORT', 'OBJECT_STORAGE_BUCKET'])('rejects alias %s in the plan before a workload is created', alias => {
    const problems = provider === 'aws' ? awsEngineProblems : azureEngineProblems;
    expect(problems(specFor(provider, alias), 'staging').join(' ')).toContain(alias);
    expect(problems(specFor(provider), 'staging')).toEqual([]);
  });
});
