import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import {
  AZURE_WORKER_FALLBACK_CRON, azureFallbackJobName, azureWorkerWakeUrl, buildAzureEnvironmentConfiguration,
} from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { projectAzureWorkloadBindings } from '../../adapters/providers/azure/azure-diagnostics.client.js';
import { azureEngineProblems, buildAzureEngineInput } from '../infrastructure-engine-azure.js';
import {
  awsWorkerWakeArn, buildAwsConfiguration,
} from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { awsQueueWorkerCommand, queueWakeDefinition } from '../../adapters/providers/aws/tofu/aws-engine.tasks.js';
import { projectAwsWorkloadBindings } from '../../adapters/providers/aws/aws-diagnostics.client.js';
import { awsEngineProblems, buildAwsEngineInput } from '../infrastructure-engine-aws.js';
import { awsCostReview, azureCostReview, continuousWorkerWarnings } from '../environment-costs.js';
import { describeCloudChanges } from '../../presentation/plan-cloud-changes.js';
import { WORKER_WAKE_URL_KEY, workerWakeUrlEnvName } from '../../domain/spec/worker-mode.js';
import { parseEngineCiBinding } from '../../domain/spec/engine-ci-binding.js';

const UUID = '11111111-1111-4111-8111-111111111111';
const AZURE_CTX = {
  connection: { tenantId: UUID, subscriptionId: UUID, resourceGroup: 'hv-studio', location: 'eastus2' },
  prefix: 'hv-studio-staging',
  shared: {
    registryId: `/subscriptions/${UUID}/resourceGroups/hv-studio/providers/Microsoft.ContainerRegistry/registries/hvstudioreg`,
    registryLoginServer: 'hvstudioreg.azurecr.io',
    appsEnvironmentId: `/subscriptions/${UUID}/resourceGroups/hv-studio/providers/Microsoft.App/managedEnvironments/hv-studio-shared-apps`,
  },
  vault: { name: 'hv-studio-kv', id: `/subscriptions/${UUID}/resourceGroups/hv-studio/providers/Microsoft.KeyVault/vaults/hv-studio-kv`, uri: 'https://hv-studio-kv.vault.azure.net/' },
  environment: { id: 'env-1', platformBindings: {} },
} as never;

const AWS_CTX = {
  connection: { accountId: '111122223333', region: 'us-east-1' },
  prefix: 'hv-studio-staging',
  parameterPath: '/hypervibe/env-1/',
  environment: { id: 'env-1', platformBindings: {} },
  shared: { placement: 'app' as const, clusterArn: 'arn:aws:rds:us-east-1:111122223333:cluster:hv-studio-shared-postgres' },
  database: { name: 'app_staging', owner: 'app_staging_owner', waker: 'app_staging_waker' },
} as never;

describe('Azure queue-triggered on-demand workers (mode: "on-demand")', () => {
  const azureSpec = projectSpecSchema.parse({
    version: 1, project: 'studio',
    environments: {
      staging: {
        hosting: { provider: 'azure' },
        services: {
          web: { workloadKind: 'web', public: true, startCommand: 'node server.js' },
          worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node worker.js' },
        },
      },
    },
  });

  it('generates a private internal Container App (0-1 HTTP scale) + 5-minute fallback job and injects WORKER_WAKE_URL', () => {
    expect(azureEngineProblems(azureSpec, 'staging')).toEqual([]);
    const input = buildAzureEngineInput(azureSpec, 'staging', AZURE_CTX, { secretKeys: [], image: 'hvstudioreg.azurecr.io/app:v1' });
    const config = buildAzureEnvironmentConfiguration(input);
    const apps = (config.files['apps.tf.json'] as any).resource.azurerm_container_app;
    const jobs = (config.files['jobs.tf.json'] as any).resource.azurerm_container_app_job;
    const expectedWakeUrl = azureWorkerWakeUrl('hv-studio-staging-worker');

    expect(expectedWakeUrl).toBe('http://hv-studio-staging-worker/_hypervibe/drain');
    expect(apps.worker.ingress).toEqual([{
      external_enabled: false, target_port: 8080, transport: 'auto', allow_insecure_connections: true,
      traffic_weight: [{ latest_revision: true, percentage: 100 }],
    }]);
    expect(apps.worker.template[0].min_replicas).toBe(0);
    expect(apps.worker.template[0].max_replicas).toBe(1);
    expect(apps.worker.template[0].http_scale_rule).toEqual([{ name: 'wake', concurrent_requests: '1' }]);

    const webEnv = Object.fromEntries(apps.web.template[0].container[0].env.map((e: any) => [e.name, e.value]));
    const workerEnv = Object.fromEntries(apps.worker.template[0].container[0].env.map((e: any) => [e.name, e.value]));
    expect(webEnv[WORKER_WAKE_URL_KEY]).toBe(expectedWakeUrl);
    expect(webEnv[workerWakeUrlEnvName('worker')]).toBe(expectedWakeUrl);
    expect(workerEnv[WORKER_WAKE_URL_KEY]).toBe(expectedWakeUrl);

    expect(jobs.worker_fallback).toMatchObject({
      name: azureFallbackJobName('hv-studio-staging-worker'),
      replica_timeout_in_seconds: 240,
      replica_retry_limit: 0,
      schedule_trigger_config: [{ cron_expression: AZURE_WORKER_FALLBACK_CRON, parallelism: 1, replica_completion_count: 1 }],
      depends_on: ['azurerm_container_app.worker'],
    });
    expect(jobs.worker_fallback.template[0].container[0].env).toEqual([{ name: WORKER_WAKE_URL_KEY, value: expectedWakeUrl }]);
    expect(config.resources['azurerm_container_app_job.worker_fallback']).toMatchObject({ actionId: 'service:worker' });
  });

  it('fits fallback job names within Azure Container Apps 32-char limit and omits singular WORKER_WAKE_URL when multiple queue workers exist', () => {
    const longName = azureFallbackJobName('hv-very-long-app-staging-worker1');
    expect(longName.length).toBeLessThanOrEqual(32);
    expect(longName).toMatch(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/);

    const multi = projectSpecSchema.parse({
      version: 1, project: 'studio',
      environments: {
        staging: {
          hosting: { provider: 'azure' },
          services: {
            web: { workloadKind: 'web' },
            emails: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node emails.js' },
            renders: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node renders.js' },
          },
        },
      },
    });
    const config = buildAzureEnvironmentConfiguration(buildAzureEngineInput(multi, 'staging', AZURE_CTX, { secretKeys: [], image: 'hvstudioreg.azurecr.io/app:v1' }));
    const webEnv = Object.fromEntries((config.files['apps.tf.json'] as any).resource.azurerm_container_app.web.template[0].container[0].env.map((e: any) => [e.name, e.value]));
    expect(webEnv[WORKER_WAKE_URL_KEY]).toBeUndefined();
    expect(webEnv.WORKER_WAKE_URL_EMAILS).toBe('http://hv-studio-staging-emails/_hypervibe/drain');
    expect(webEnv.WORKER_WAKE_URL_RENDERS).toBe('http://hv-studio-staging-renders/_hypervibe/drain');
  });

  it('rejects envVars/databaseEnvAliases collisions with WORKER_WAKE_URL and omits url from internal worker bindings', () => {
    const conflictSpec = projectSpecSchema.parse({
      version: 1, project: 'studio',
      environments: {
        staging: {
          hosting: { provider: 'azure' },
          envVars: { WORKER_WAKE_URL: 'http://custom' },
          services: { worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node worker.js' } },
        },
      },
    });
    expect(() => buildAzureEnvironmentConfiguration(buildAzureEngineInput(conflictSpec, 'staging', AZURE_CTX, { secretKeys: [], image: 'hvstudioreg.azurecr.io/app:v1' })))
      .toThrow(/WORKER_WAKE_URL is set by Hypervibe/);

    const aliasSpec = projectSpecSchema.parse({
      version: 1, project: 'studio',
      environments: {
        staging: {
          hosting: { provider: 'azure' },
          database: { provider: 'azure-postgres', version: 17 },
          services: {
            web: { workloadKind: 'web', databaseEnvAliases: { WORKER_WAKE_URL: 'DATABASE_URL' } },
            worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node worker.js' },
          },
        },
      },
    });
    expect(azureEngineProblems(aliasSpec, 'staging').some((p) => p.includes('WORKER_WAKE_URL'))).toBe(true);

    const state = {
      values: {
        root_module: {
          resources: [
            {
              address: 'azurerm_container_app.web',
              values: {
                id: `/subscriptions/${UUID}/resourceGroups/hv-studio/providers/Microsoft.App/containerApps/hv-studio-staging-web`,
                ingress: [{ fqdn: 'web.eastus2.azurecontainerapps.io' }],
              },
            },
            {
              address: 'azurerm_container_app.worker',
              values: {
                id: `/subscriptions/${UUID}/resourceGroups/hv-studio/providers/Microsoft.App/containerApps/hv-studio-staging-worker`,
                ingress: [{ fqdn: 'worker.internal.eastus2.azurecontainerapps.io' }],
              },
            },
          ],
        },
      },
    };
    const bindings = projectAzureWorkloadBindings(state, azureSpec.environments.staging!.services, { subscriptionId: UUID, resourceGroup: 'hv-studio', location: 'eastus2' });
    expect(bindings.web?.url).toBe('https://web.eastus2.azurecontainerapps.io');
    expect(bindings.worker?.url).toBeUndefined();
    expect(bindings.worker?.resourceType).toBe('container-app');
  });

  it('reports honest $0 idle cost with 240s HTTP cap note, no continuous warning, and the planned worker resources', () => {
    const env = azureSpec.environments.staging!;
    expect(continuousWorkerWarnings(env)).toEqual([]);
    const review = azureCostReview(env, 'staging', azureSpec);
    const workerLine = review.items.find((line) => line.item.includes('Worker worker'));
    expect(workerLine?.fixedMonthlyUsd).toBe(0);
    expect(workerLine?.estimate).toContain('240 seconds');

    const described = describeCloudChanges({
      id: 'service:worker', name: 'worker', kind: 'service', provider: 'azure', type: 'create', verified: true,
      fields: [], dependsOn: [], billable: true, dataBearing: false, requiresConfirm: false,
      addresses: ['azurerm_container_app.worker', 'azurerm_container_app_job.worker_fallback'],
      reason: 'OpenTofu will create azurerm_container_app.worker, create azurerm_container_app_job.worker_fallback.',
    });
    expect(described?.components).toContainEqual(expect.objectContaining({
      operation: 'create', address: 'azurerm_container_app_job.worker_fallback', subject: expect.any(String),
    }));
  });
});

describe('AWS queue-triggered on-demand workers (mode: "on-demand")', () => {
  const awsSpec = projectSpecSchema.parse({
    version: 1, project: 'studio',
    environments: {
      staging: {
        hosting: { provider: 'aws' },
        database: { provider: 'rds', version: 17 },
        services: {
          web: { workloadKind: 'web', public: true, startCommand: 'node server.js' },
          worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node worker.js' },
          nightly: { workloadKind: 'cron', cronSchedule: '0 3 * * *', startCommand: 'node nightly.js' },
        },
      },
    },
  });

  it('requires startCommand for AWS queue-triggered workers and builds a self-draining Fargate task + Step Functions wake doorbell + Aurora-pause-safe fallback', () => {
    const missingCmd = projectSpecSchema.parse({
      version: 1, project: 'studio',
      environments: { staging: { hosting: { provider: 'aws' }, services: { worker: { workloadKind: 'worker', mode: 'on-demand' } } } },
    });
    expect(awsEngineProblems(missingCmd, 'staging')).toContainEqual(expect.stringContaining('add startCommand'));
    expect(awsEngineProblems(awsSpec, 'staging')).toEqual([]);

    const input = buildAwsEngineInput(awsSpec, 'staging', AWS_CTX, { secretKeys: ['API_KEY'], image: '111122223333.dkr.ecr.us-east-1.amazonaws.com/hv-studio-staging:v1' });
    expect(input.auroraAutoPauses).toBe(true);
    const config = buildAwsConfiguration(input);
    const tasks = (config.files['tasks.tf.json'] as any).resource;
    const expectedWakeArn = awsWorkerWakeArn('111122223333', 'us-east-1', 'hv-studio-staging-worker');

    // No always-running ECS service for queue-triggered workers; runs as on-demand Fargate task definition.
    expect(tasks.aws_ecs_service).toBeUndefined();
    const def = JSON.parse(tasks.aws_ecs_task_definition.worker.container_definitions)[0];
    expect(def.command).toEqual(awsQueueWorkerCommand('node worker.js'));
    expect(def.command[2]).not.toMatch(/\$\{/);
    expect(def.command[2]).toContain('/_hypervibe/drain');
    expect(def.command[4]).toBe('node worker.js');

    // WORKER_WAKE_URL injected into web, worker, and cron jobs.
    const webEnv = Object.fromEntries(tasks.aws_ecs_express_gateway_service.web.primary_container[0].environment.map((e: any) => [e.name, e.value]));
    expect(webEnv[WORKER_WAKE_URL_KEY]).toBe(expectedWakeArn);
    expect(webEnv[workerWakeUrlEnvName('worker')]).toBe(expectedWakeArn);

    // Step Functions Express wake machine + 5-minute fallback schedule + cron jobs_finished trigger.
    expect(tasks.aws_sfn_state_machine.worker_wake).toMatchObject({ name: 'hv-studio-staging-worker-wake', type: 'EXPRESS' });
    expect(tasks.aws_sfn_state_machine.worker_wake.definition).toContain('${jsonencode(data.aws_subnets.default.ids)}');
    expect(tasks.aws_sfn_state_machine.worker_wake.definition).toContain('RequestCountPerTarget');
    expect(tasks.aws_scheduler_schedule.worker_fallback).toMatchObject({
      name: 'hv-studio-staging-worker-fallback',
      schedule_expression: 'rate(5 minutes)',
    });
    expect(tasks.aws_cloudwatch_event_target.worker_wake).toBeDefined();
    expect(config.resources['aws_sfn_state_machine.worker_wake']).toMatchObject({ actionId: 'service:worker' });
    expect(config.resources['aws_scheduler_schedule.worker_fallback']).toMatchObject({ actionId: 'service:worker' });
    expect(config.resources['aws_ecs_service.worker']).toMatchObject({ actionId: 'service:worker' });
  });

  it('scopes IAM least-privilege on both shared and per-service roles, monitors as tasks, and projects ecs-task bindings with fallback scheduleArn', () => {
    const scopedSpec = projectSpecSchema.parse({
      version: 1, project: 'studio', gitRemoteUrl: 'https://github.com/owner/repo.git',
      secrets: { WORKER_SECRET: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', environments: ['staging'], services: ['worker'] } },
      environments: {
        staging: {
          hosting: { provider: 'aws' },
          database: { provider: 'rds', version: 17 },
          deploy: { strategy: 'branch', branch: 'main' },
          alarms: true,
          services: {
            web: { workloadKind: 'web', public: true, startCommand: 'node server.js' },
            worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node worker.js' },
          },
        },
      },
    });
    const input = buildAwsEngineInput(scopedSpec, 'staging', AWS_CTX, { secretKeys: ['WORKER_SECRET'], image: '111122223333.dkr.ecr.us-east-1.amazonaws.com/hv-studio-staging:v1' });
    const config = buildAwsConfiguration(input);
    const base = (config.files['base.tf.json'] as any).resource;
    const expectedWakeArn = awsWorkerWakeArn('111122223333', 'us-east-1', 'hv-studio-staging-worker');

    const runtimePolicy = JSON.parse(base.aws_iam_role_policy.runtime.policy).Statement;
    const workerPolicy = JSON.parse(base.aws_iam_role_policy.service_worker.policy).Statement;
    const controlPolicy = JSON.parse(base.aws_iam_role_policy.control.policy).Statement;
    expect(runtimePolicy).toContainEqual({ Sid: 'WakeWorkers', Effect: 'Allow', Action: 'states:StartExecution', Resource: [expectedWakeArn] });
    expect(workerPolicy).toContainEqual({ Sid: 'WakeWorkers', Effect: 'Allow', Action: 'states:StartExecution', Resource: [expectedWakeArn] });
    expect(controlPolicy.find((s: any) => s.Sid === 'RunTasks').Resource).toContain('arn:aws:ecs:us-east-1:111122223333:task-definition/hv-studio-staging-worker');
    expect(controlPolicy.find((s: any) => s.Sid === 'StartWakers').Resource).toEqual([expectedWakeArn]);

    // CI policy omits ReleaseWorkers (no ECS service) while keeping RegisterTaskRevision.
    const ciPolicy = JSON.parse((config.files['ci.tf.json'] as any).resource.aws_iam_role_policy.ci.policy).Statement;
    expect(ciPolicy.find((s: any) => s.Sid === 'ReleaseWorkers')).toBeUndefined();
    expect(ciPolicy.find((s: any) => s.Sid === 'RegisterTaskRevision').Resource).toContain('arn:aws:ecs:us-east-1:111122223333:task-definition/hv-studio-staging-worker:*');

    // Monitoring watches worker via failed-task EventBridge rule, not ECS Service CPU widget.
    const monitoring = (config.files['runtime-monitoring.tf.json'] as any).resource;
    expect(monitoring.aws_cloudwatch_event_rule.runtime_failed_jobs.event_pattern).toContain('hv-studio-staging-worker:');

    // Direct RunTask without WebGroups when Aurora doesn't auto-pause.
    const direct = queueWakeDefinition({ cluster: 'c', taskDefinition: 't', securityGroup: 'sg' });
    expect(direct.StartAt).toBe('RunTask');

    // Bindings project ecs-task and fallback scheduleArn.
    const state = {
      values: {
        root_module: {
          resources: [
            { address: 'aws_ecs_cluster.main', values: { arn: 'arn:aws:ecs:us-east-1:111122223333:cluster/hv-studio-staging' } },
            {
              address: 'aws_ecs_task_definition.worker',
              values: {
                arn: 'arn:aws:ecs:us-east-1:111122223333:task-definition/hv-studio-staging-worker:1',
                container_definitions: JSON.stringify([{ name: 'app', logConfiguration: { options: { 'awslogs-group': '/hypervibe/hv-studio-staging/tasks', 'awslogs-stream-prefix': 'hv-studio-staging-worker' } } }]),
              },
            },
            {
              address: 'aws_scheduler_schedule.worker_fallback',
              values: { arn: 'arn:aws:scheduler:us-east-1:111122223333:schedule/default/hv-studio-staging-worker-fallback' },
            },
          ],
        },
      },
    };
    const bindings = projectAwsWorkloadBindings(state, awsSpec.environments.staging!.services, { accountId: '111122223333', region: 'us-east-1', includeReleaseOwner: true });
    expect(bindings.worker).toMatchObject({
      workloadKind: 'worker',
      resourceType: 'ecs-task',
      serviceId: 'arn:aws:ecs:us-east-1:111122223333:task-definition/hv-studio-staging-worker:1',
      scheduleArn: 'arn:aws:scheduler:us-east-1:111122223333:schedule/default/hv-studio-staging-worker-fallback',
    });
  });

  it('reports honest $0 idle cost, no continuous warning, and the planned worker resources', () => {
    const env = awsSpec.environments.staging!;
    expect(continuousWorkerWarnings(env)).toEqual([]);
    const review = awsCostReview(env, 'staging', awsSpec);
    const workerLine = review.items.find((line) => line.item.includes('Worker worker'));
    expect(workerLine?.fixedMonthlyUsd).toBe(0);
    expect(workerLine?.estimate).toContain('Aurora auto-pauses');
    expect(workerLine?.estimate).toContain('private producer');

    // Without an auto-pausing Aurora + public web traffic gate, the 5-minute fallback launches a Fargate task
    // every 5 minutes (~8,760 starts × 1-minute billing minimum = ~146 task-hours/month), so idle cost is non-zero.
    const noWebSpec = projectSpecSchema.parse({
      version: 1, project: 'studio',
      environments: {
        staging: {
          hosting: { provider: 'aws' },
          database: { provider: 'rds', version: 17 },
          services: {
            worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node worker.js' },
          },
        },
      },
    });
    const noWebReview = awsCostReview(noWebSpec.environments.staging!, 'staging', noWebSpec);
    const noWebWorker = noWebReview.items.find((line) => line.item.includes('Worker worker'));
    expect(noWebWorker?.fixedMonthlyUsd).toBe(3);
    expect(noWebWorker?.estimate).toContain('146 task-hours');
    expect(noWebWorker?.estimate).toContain('1-minute');

    const dedicatedDbSpec = projectSpecSchema.parse({
      version: 1, project: 'studio',
      environments: {
        prod: {
          hosting: { provider: 'aws' },
          database: { provider: 'rds', version: 17, placement: 'dedicated' },
          services: {
            web: { workloadKind: 'web', public: true, startCommand: 'node server.js' },
            worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'node worker.js' },
          },
        },
      },
    });
    const dedicatedReview = awsCostReview(dedicatedDbSpec.environments.prod!, 'prod', dedicatedDbSpec);
    const dedicatedWorker = dedicatedReview.items.find((line) => line.item.includes('Worker worker'));
    expect(dedicatedWorker?.fixedMonthlyUsd).toBe(3);

    const described = describeCloudChanges({
      id: 'service:worker', name: 'worker', kind: 'service', provider: 'aws', type: 'create', verified: true,
      fields: [], dependsOn: [], billable: true, dataBearing: false, requiresConfirm: false,
      addresses: ['aws_ecs_task_definition.worker', 'aws_sfn_state_machine.worker_wake', 'aws_scheduler_schedule.worker_fallback'],
      reason: 'OpenTofu will create aws_ecs_task_definition.worker, create aws_sfn_state_machine.worker_wake, create aws_scheduler_schedule.worker_fallback.',
    });
    for (const address of ['aws_sfn_state_machine.worker_wake', 'aws_scheduler_schedule.worker_fallback']) {
      expect(described?.components).toContainEqual(expect.objectContaining({ operation: 'create', address, subject: expect.any(String) }));
    }
  });

  it('passes POSIX sh syntax checks and safely defaults PORT without OpenTofu ${} interpolation', () => {
    const [shell, flag, script] = awsQueueWorkerCommand('node worker.js');
    expect(shell).toBe('sh');
    expect(flag).toBe('-c');
    expect(script).not.toMatch(/\$\{/);
    const syntax = spawnSync('sh', ['-n', '-c', script], { encoding: 'utf8' });
    expect(syntax.status).toBe(0);
    // Verify the preamble safely defaults PORT when unset and keeps set -u active afterward.
    const preamble = `${script!.split('\n').slice(0, 4).join('\n')}\nprintf '%s' "$PORT"`;
    const env = { ...process.env };
    delete env.PORT;
    const run = spawnSync('sh', ['-c', preamble], { env, encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('8080');
  });

  it('accepts ecs-task bindings for AWS queue-triggered on-demand workers in CI bindings', () => {
    const parsed = parseEngineCiBinding({
      version: 1, provider: 'aws', environmentId: 'env-1', environmentName: 'staging', repository: 'owner/app',
      branch: 'main', region: 'us-east-1', prefix: 'hv-studio-staging', appliedContractHash: 'a'.repeat(64),
      aws: {
        accountId: '111122223333',
        roleArn: 'arn:aws:iam::111122223333:role/hypervibe/app/hv-studio-staging-ci',
        buildProjectArn: 'arn:aws:codebuild:us-east-1:111122223333:project/hv-studio-staging-images',
        sourceBucket: 'hv-studio-staging-build-111122223333',
        repositoryUrl: '111122223333.dkr.ecr.us-east-1.amazonaws.com/hv-studio-staging',
      },
      services: {
        worker: {
          workloadKind: 'worker',
          resourceType: 'ecs-task',
          region: 'us-east-1',
          serviceId: 'arn:aws:ecs:us-east-1:111122223333:task-definition/hv-studio-staging-worker:1',
          clusterArn: 'arn:aws:ecs:us-east-1:111122223333:cluster/hv-studio-staging',
          taskDefinitionArn: 'arn:aws:ecs:us-east-1:111122223333:task-definition/hv-studio-staging-worker:1',
        },
      },
    });
    expect(parsed.services.worker?.resourceType).toBe('ecs-task');
  });
});
