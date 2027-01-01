import { directDatabaseAliasEntries } from '../../../../domain/services/database-env.js';
import type { EngineResourceMapping } from '../../../../domain/ports/infrastructure-engine.port.js';
import { WORKER_WAKE_URL_KEY, workerWakeUrlEnvName } from '../../../../domain/spec/worker-mode.js';
import { awsCronScheduleTofuState } from '../../../../domain/spec/cron-schedule-state.js';
import type { AwsRuntimeIdentity } from './aws-engine.identity.js';
import { AWS_WEB_PORT, AWS_WORKER_LOGIN_TAG, awsKey, awsWebInfrastructureRoleArn, awsWorkerLoginAddress, awsWorkerWakeArn, schedulerCron, type AwsEngineInput, type AwsTaskInput, type AwsWebServiceInput } from './aws-engine.config.js';

/** Escapes `${` so OpenTofu leaves Step Functions/JSONPath text alone, keeping `${aws_...}` and `${jsonencode(...)}` references. */
const literal = (text: string) => text.replace(/\$\{(?!aws_|jsonencode\()/g, () => '$${');

const AWS_WORKER_DRAIN_PATH = '/_hypervibe/drain';

const AWS_QUEUE_WORKER_SCRIPT = [
  'set -e',
  '[ -n "$PORT" ] || PORT=8080',
  'export PORT',
  'set -u',
  'sh -c "$1" &',
  'PID=$!',
  'cleanup() { kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; }',
  'trap cleanup EXIT INT TERM',
  'if command -v node >/dev/null 2>&1; then',
  `  HV_PID="$PID" node -e 'const u="http://127.0.0.1:"+process.env.PORT+"${AWS_WORKER_DRAIN_PATH}",pid=+process.env.HV_PID,end=Date.now()+600000,boot=Date.now()+30000;(async()=>{let started=false;for(let n=0;n<50;){try{process.kill(pid,0)}catch{process.exit(1)}try{const r=await fetch(u,{method:"POST",signal:AbortSignal.timeout(Math.max(1000,end-Date.now()))});if(!r.ok)process.exit(1);started=true;n++;const b=await r.json().catch(()=>({}));if(!b||!b.hasMore||Date.now()>=end)return}catch(e){if(!started&&Date.now()<boot&&e&&e.cause&&(e.cause.code==="ECONNREFUSED"||e.cause.code==="ECONNRESET")){await new Promise(r=>setTimeout(r,250));continue}process.exit(1)}}})()'`,
  'elif command -v python3 >/dev/null 2>&1; then',
  `  HV_PID="$PID" python3 -c 'import json,os,time,urllib.request,urllib.error;u="http://127.0.0.1:"+os.environ["PORT"]+"${AWS_WORKER_DRAIN_PATH}";pid=int(os.environ["HV_PID"]);end=time.monotonic()+600;boot=time.monotonic()+30;started=False;n=0\nwhile n<50:\n os.kill(pid,0)\n try:\n  req=urllib.request.Request(u,method="POST")\n  with urllib.request.urlopen(req,timeout=max(1,end-time.monotonic())) as r:\n   if r.status>=300: raise SystemExit(1)\n   started=True;n+=1;raw=r.read().decode() or "{}"\n   body=json.loads(raw) if raw.strip().startswith("{") else {}\n   if not body.get("hasMore") or time.monotonic()>=end: break\n except (urllib.error.URLError,ConnectionError,OSError):\n  if not started and time.monotonic()<boot: time.sleep(0.25); continue\n  raise SystemExit(1)'`,
  'else',
  '  echo "Hypervibe on-demand worker task requires node or python3 in the container." >&2',
  '  exit 1',
  'fi',
].join('\n');

/** Wraps an on-demand worker startCommand so an AWS Fargate task starts the server, drains /_hypervibe/drain, and exits cleanly. */
export function awsQueueWorkerCommand(startCommand: string): string[] {
  return ['sh', '-c', AWS_QUEUE_WORKER_SCRIPT, '--', startCommand];
}

/** The port a web service listens on: its PORT setting, or 8080. */
export function webPort(service: Pick<AwsWebServiceInput, 'env'>): number {
  const port = Number(service.env?.PORT ?? AWS_WEB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a port number.');
  return port;
}

/**
 * Web services, workers and scheduled jobs on Fargate in the default VPC's public subnets:
 * a public IP while a task runs instead of a NAT gateway. On-demand workers
 * sit at zero tasks; every minute a Step Functions Express check counts
 * pending work through the Data API with a read-only login and sets 0 or 1
 * tasks. A failed count keeps one task running (fails open, like GCP).
 *
 * A public web service is an ECS Express Mode service: AWS gives it an HTTPS
 * address on a load balancer shared by the account's Express services, replaces
 * containers gradually on release and rolls back a release that fails. A web
 * service that is not public is an ordinary service with no route to it.
 */
export function addTasks(input: AwsEngineInput, files: Record<string, unknown>, resources: Record<string, EngineResourceMapping>, identity: AwsRuntimeIdentity): void {
  const workers = input.workers ?? [];
  const jobs = input.jobs ?? [];
  const web = input.services ?? [];
  const queueWorkers = workers.filter((worker) => worker.queueOnDemand);
  const wakeEnv: Record<string, string> = {};
  for (const worker of queueWorkers) {
    wakeEnv[workerWakeUrlEnvName(worker.logicalName)] = awsWorkerWakeArn(input.accountId, input.region, worker.resourceName);
  }
  if (queueWorkers.length === 1) {
    wakeEnv[WORKER_WAKE_URL_KEY] = awsWorkerWakeArn(input.accountId, input.region, queueWorkers[0]!.resourceName);
  }
  const wakeEnvKeys = Object.keys(wakeEnv);
  if (!workers.length && !jobs.length && !web.length) return;
  const shared: EngineResourceMapping = { actionId: 'tasks:cluster', kind: 'service', name: 'tasks' };
  for (const address of ['aws_ecs_cluster.main', 'aws_ecs_cluster_capacity_providers.main', 'aws_security_group.tasks', 'aws_cloudwatch_log_group.tasks']) resources[address] = shared;
  const parameterArn = (key: string) => `arn:aws:ssm:${input.region}:${input.accountId}:parameter${input.parameterPath}${key}`;
  const environment = (env: Record<string, string> | undefined) => {
    const conflicts = Object.keys(env ?? {}).filter((name) => wakeEnvKeys.includes(name));
    if (conflicts.length) throw new Error(`${conflicts.join(', ')} ${conflicts.length === 1 ? 'is' : 'are'} set by Hypervibe; remove ${conflicts.length === 1 ? 'it' : 'them'} from envVars.`);
    return Object.entries({ ...env, ...wakeEnv, HYPERVIBE_PARAMETER_PATH: input.parameterPath })
      .filter(([key]) => !['NODE_AUTH_TOKEN', 'NPM_TOKEN'].includes(key)).map(([name, value]) => ({ name, value }));
  };
  const secretRefs = (task: AwsTaskInput) => {
    const keys = identity.secretKeys(task);
    const target = keys.includes('DATABASE_URL') ? parameterArn('DATABASE_URL') : undefined;
    return [...keys.map(key => [key, parameterArn(key)] as const), ...directDatabaseAliasEntries(target, task.databaseEnvAliases)];
  };
  // A workload's own role when a limited secret names it, otherwise the shared runtime role.
  const roleArn = (task: AwsTaskInput) => `\${aws_iam_role.${identity.roleKey(task)}.arn}`;
  // Schedules, wakers and their events: the shared runtime role, or the control role once a secret names services.
  const controlRoleArn = `\${aws_iam_role.${identity.controlKey}.arn}`;
  const taskDefinition = (task: AwsTaskInput) => ({
    // Releases register new revisions; tracking the latest keeps them from reading as drift.
    family: task.resourceName, track_latest: true, requires_compatibilities: ['FARGATE'], network_mode: 'awsvpc',
    cpu: String(task.cpu ?? 256), memory: String(task.memory ?? 512),
    execution_role_arn: roleArn(task), task_role_arn: roleArn(task),
    runtime_platform: [{ operating_system_family: 'LINUX', cpu_architecture: 'X86_64' }],
    container_definitions: JSON.stringify([{
      name: 'app', image: task.initialImageUri, essential: true, ...(task.command ? { command: task.command } : {}),
      environment: environment(task.env),
      // Fargate reads each secret from Parameter Store at start; values never enter engine state.
      secrets: secretRefs(task).map(([name, valueFrom]) => ({ name, valueFrom })),
      logConfiguration: { logDriver: 'awslogs', options: { 'awslogs-group': `/hypervibe/${input.prefix}/tasks`, 'awslogs-region': input.region, 'awslogs-stream-prefix': task.resourceName } },
    }]),
  });
  const network = [{ subnets: '${data.aws_subnets.default.ids}', security_groups: ['${aws_security_group.tasks.id}'], assign_public_ip: true }];
  const definitions: Record<string, unknown> = {};
  const services: Record<string, unknown> = {};
  const machines: Record<string, unknown> = {};
  const schedules: Record<string, unknown> = {};
  const secrets: Record<string, unknown> = {};
  const express: Record<string, unknown> = {};
  const outputs: Record<string, unknown> = {};

  for (const service of web) {
    const key = awsKey(service.logicalName);
    const port = webPort(service);
    const mapping: EngineResourceMapping = { actionId: `service:${service.logicalName}`, kind: 'service', name: service.logicalName, billable: true,
      costAttributes: ['cpu', 'memory', 'desired_count', 'scaling_target.*.min_task_count', 'scaling_target.*.max_task_count'] };
    const env = { ...service.env, PORT: String(port) };
    // Environments created when web services ran on Lambda: removing those resources is part of replacing the service.
    for (const address of [`aws_lambda_function.${key}`, `aws_lambda_function_url.${key}`, `aws_lambda_permission.${key}_url`, `aws_lambda_permission.${key}_invoke`, `aws_cloudwatch_log_group.${key}`]) resources[address] = mapping;
    if (!service.public) {
      definitions[key] = taskDefinition({ ...service, env });
      services[key] = { name: service.resourceName, cluster: '${aws_ecs_cluster.main.id}', task_definition: `\${aws_ecs_task_definition.${key}.arn}`, launch_type: 'FARGATE',
        desired_count: service.minInstances ?? 1, network_configuration: network, deployment_circuit_breaker: [{ enable: true, rollback: true }] };
      resources[`aws_ecs_task_definition.${key}`] = mapping;
      resources[`aws_ecs_service.${key}`] = mapping;
      continue;
    }
    const minTasks = service.minInstances ?? 1;
    const maxTasks = service.maxInstances ?? Math.max(3, minTasks);
    express[key] = {
      service_name: service.resourceName, cluster: '${aws_ecs_cluster.main.name}',
      execution_role_arn: roleArn(service), task_role_arn: roleArn(service),
      infrastructure_role_arn: awsWebInfrastructureRoleArn(input.accountId),
      cpu: String(service.cpu ?? 256), memory: String(service.memory ?? 1024), health_check_path: service.healthCheckPath ?? '/',
      primary_container: [{
        image: service.initialImageUri, container_port: port, ...(service.command ? { command: service.command } : {}),
        aws_logs_configuration: [{ log_group: '${aws_cloudwatch_log_group.tasks.name}', log_stream_prefix: service.resourceName }],
        environment: environment(env),
        // Fargate reads each secret from Parameter Store at start; values never enter engine state.
        secret: secretRefs(service).map(([name, value_from]) => ({ name, value_from })),
      }],
      // Two public subnets: the containers get a public address for outbound calls, and the load balancer pays for two
      // public addresses instead of one per zone. The security group admits the web port only from inside the network,
      // where the load balancer is, so nothing on the internet reaches a container directly.
      network_configuration: [{ subnets: '${slice(sort(data.aws_subnets.default.ids), 0, 2)}', security_groups: ['${aws_security_group.tasks.id}'] }],
      scaling_target: [{ min_task_count: minTasks, max_task_count: maxTasks, auto_scaling_metric: 'AVERAGE_CPU', auto_scaling_target_value: 60 }],
      wait_for_steady_state: true,
      depends_on: ['aws_ecs_cluster_capacity_providers.main', `aws_iam_role_policy.${identity.roleKey(service)}`],
      // The release path (CI or hv_deploy) owns the image after creation.
      lifecycle: [{ ignore_changes: ['primary_container[0].image', 'primary_container[0].command'] }],
    };
    resources[`aws_ecs_express_gateway_service.${key}`] = mapping;
    outputs[`service_${key}_url`] = { value: `\${aws_ecs_express_gateway_service.${key}.ingress_paths[0].endpoint}` };
  }

  for (const worker of workers) {
    const key = awsKey(worker.logicalName);
    const mapping: EngineResourceMapping = { actionId: `service:${worker.logicalName}`, kind: 'service', name: worker.logicalName, billable: true,
      costAttributes: ['cpu', 'memory', 'desired_count'] };
    if (worker.queueOnDemand) {
      const startCommand = worker.startCommand;
      if (!startCommand) throw new Error(`Worker ${worker.logicalName} needs startCommand for AWS on-demand mode.`);
      definitions[key] = taskDefinition({ ...worker, command: awsQueueWorkerCommand(startCommand) });
      const wakeName = `${worker.resourceName}-wake`;
      const rawDefinition = JSON.stringify(queueWakeDefinition({
        cluster: '${aws_ecs_cluster.main.arn}',
        taskDefinition: `\${aws_ecs_task_definition.${key}.arn_without_revision}`,
        securityGroup: '${aws_security_group.tasks.id}',
        webServices: input.auroraAutoPauses ? web.filter((service) => service.public).map((service) => service.resourceName) : [],
      })).replace('"__HV_SUBNETS__"', '${jsonencode(data.aws_subnets.default.ids)}');
      machines[`${key}_wake`] = {
        name: wakeName, type: 'EXPRESS', role_arn: controlRoleArn,
        definition: literal(rawDefinition),
      };
      schedules[`${key}_fallback`] = {
        name: `${worker.resourceName}-fallback`, schedule_expression: 'rate(5 minutes)', flexible_time_window: [{ mode: 'OFF' }],
        target: [{ arn: `\${aws_sfn_state_machine.${key}_wake.arn}`, role_arn: controlRoleArn, input: JSON.stringify({ source: 'fallback' }) }],
      };
      for (const address of [
        `aws_ecs_task_definition.${key}`,
        `aws_ecs_service.${key}`,
        `aws_sfn_state_machine.${key}_wake`,
        `aws_scheduler_schedule.${key}_fallback`,
      ]) resources[address] = mapping;
      continue;
    }
    definitions[key] = taskDefinition(worker);
    services[key] = {
      name: worker.resourceName, cluster: '${aws_ecs_cluster.main.id}', task_definition: `\${aws_ecs_task_definition.${key}.arn}`, launch_type: 'FARGATE',
      desired_count: worker.paused || worker.pendingWorkQuery ? 0 : (worker.minInstances ?? 1), network_configuration: network,
      // The waker owns the task count of on-demand workers.
      ...(worker.pendingWorkQuery ? { lifecycle: [{ ignore_changes: ['desired_count'] }] } : {}),
    };
    resources[`aws_ecs_task_definition.${key}`] = mapping;
    resources[`aws_ecs_service.${key}`] = mapping;
    if (!worker.pendingWorkQuery) continue;
    if (!input.database) throw new Error(`Worker ${worker.logicalName} counts pending work in the database, so it needs one.`);
    const wakerName = `${worker.resourceName}-waker`;
    machines[`${key}_waker`] = {
      name: wakerName, type: 'EXPRESS', role_arn: controlRoleArn,
      definition: literal(JSON.stringify(wakerDefinition({
        cluster: '${aws_ecs_cluster.main.arn}', service: worker.resourceName,
        databaseArn: input.database.clusterArn, databaseName: input.database.name, webServices: web.filter((service) => service.public).map((service) => service.resourceName),
        secretArn: `\${${awsWorkerLoginAddress(worker.logicalName)}.arn}`, pendingWorkQuery: worker.pendingWorkQuery,
        ...(worker.nextWorkAtQuery ? { nextWorkAtQuery: worker.nextWorkAtQuery,
          timer: { name: `${wakerName}-next`, roleArn: controlRoleArn, machineArn: `arn:aws:states:${input.region}:${input.accountId}:stateMachine:${wakerName}` } } : {}),
      }))),
    };
    schedules[`${key}_waker`] = {
      name: wakerName, schedule_expression: 'rate(1 minute)', flexible_time_window: [{ mode: 'OFF' }],
      target: [{ arn: `\${aws_sfn_state_machine.${key}_waker.arn}`, role_arn: controlRoleArn, input: '{}' }],
    };
    if (worker.nextWorkAtQuery) {
      // The waker moves this one-time wake to the next due time; the engine only creates it.
      schedules[`${key}_waker_next`] = {
        name: `${wakerName}-next`, schedule_expression: 'at(2099-01-01T00:00:00)', state: 'DISABLED', flexible_time_window: [{ mode: 'OFF' }],
        action_after_completion: 'NONE',
        target: [{ arn: `\${aws_sfn_state_machine.${key}_waker.arn}`, role_arn: controlRoleArn, input: JSON.stringify({ force: true }) }],
        lifecycle: [{ ignore_changes: ['schedule_expression', 'state'] }],
      };
      resources[`aws_scheduler_schedule.${key}_waker_next`] = mapping;
    }
    // Hypervibe writes the read-only login after creating it; the value never enters engine state.
    secrets[`${key}_waker`] = { name: `hypervibe/${input.prefix}/${worker.resourceName}-waker`, recovery_window_in_days: 0, tags: { [AWS_WORKER_LOGIN_TAG]: 'true' } };
    for (const address of [`aws_sfn_state_machine.${key}_waker`, `aws_scheduler_schedule.${key}_waker`, `aws_secretsmanager_secret.${key}_waker`]) resources[address] = mapping;
  }
  for (const retained of input.retainedQueueWorkers ?? []) {
    const key = awsKey(retained);
    const mapping: EngineResourceMapping = { actionId: `service:${retained}`, kind: 'service', name: retained, billable: true };
    for (const address of [
      `aws_ecs_task_definition.${key}`,
      `aws_sfn_state_machine.${key}_wake`,
      `aws_scheduler_schedule.${key}_fallback`,
      `aws_cloudwatch_event_target.${key}_wake`,
    ]) {
      if (!(address in resources)) resources[address] = mapping;
    }
  }

  for (const job of jobs) {
    const key = awsKey(job.logicalName);
    const mapping: EngineResourceMapping = { actionId: `service:${job.logicalName}`, kind: 'service', name: job.logicalName, billable: true,
      costAttributes: ['cpu', 'memory'] };
    const scheduleState = awsCronScheduleTofuState(job.paused);
    definitions[key] = taskDefinition(job);
    schedules[key] = {
      name: job.resourceName, schedule_expression: schedulerCron(job.schedule), schedule_expression_timezone: job.timeZone ?? 'UTC',
      ...(scheduleState ? { state: scheduleState } : {}),
      flexible_time_window: [{ mode: 'OFF' }],
      target: [{ arn: '${aws_ecs_cluster.main.arn}', role_arn: controlRoleArn,
        ecs_parameters: [{ task_definition_arn: `\${aws_ecs_task_definition.${key}.arn_without_revision}`, launch_type: 'FARGATE', network_configuration: network }] }],
    };
    resources[`aws_ecs_task_definition.${key}`] = mapping;
    resources[`aws_scheduler_schedule.${key}`] = mapping;
  }

  // A finished scheduled job may have queued work: it starts each on-demand worker's waker right away.
  const wakers = workers.filter((worker) => worker.pendingWorkQuery && worker.nextWorkAtQuery);
  const rules: Record<string, unknown> = {};
  const targets: Record<string, unknown> = {};
  if (jobs.length && (wakers.length || queueWorkers.length)) {
    rules.jobs_finished = { name: `${input.prefix}-jobs-finished`, description: 'Hypervibe: a scheduled job finished; check for queued work',
      event_pattern: JSON.stringify({ source: ['aws.ecs'], 'detail-type': ['ECS Task State Change'],
        detail: { lastStatus: ['STOPPED'], clusterArn: [`arn:aws:ecs:${input.region}:${input.accountId}:cluster/${input.prefix}`], group: jobs.map((job) => `family:${job.resourceName}`) } }) };
    resources['aws_cloudwatch_event_rule.jobs_finished'] = shared;
    for (const worker of wakers) {
      const key = awsKey(worker.logicalName);
      targets[`${key}_waker`] = { rule: '${aws_cloudwatch_event_rule.jobs_finished.name}', target_id: `${key}-waker`.slice(0, 64),
        arn: `\${aws_sfn_state_machine.${key}_waker.arn}`, role_arn: controlRoleArn, input: JSON.stringify({ force: true }) };
      resources[`aws_cloudwatch_event_target.${key}_waker`] = { actionId: `service:${worker.logicalName}`, kind: 'service', name: worker.logicalName, billable: true };
    }
    for (const worker of queueWorkers) {
      const key = awsKey(worker.logicalName);
      targets[`${key}_wake`] = { rule: '${aws_cloudwatch_event_rule.jobs_finished.name}', target_id: `${key}-wake`.slice(0, 64),
        arn: `\${aws_sfn_state_machine.${key}_wake.arn}`, role_arn: controlRoleArn, input: JSON.stringify({ force: true }) };
      resources[`aws_cloudwatch_event_target.${key}_wake`] = { actionId: `service:${worker.logicalName}`, kind: 'service', name: worker.logicalName, billable: true };
    }
  }

  files['tasks.tf.json'] = {
    resource: {
      aws_ecs_cluster: { main: { name: input.prefix } },
      // Express Mode services run on the cluster's Fargate capacity provider.
      aws_ecs_cluster_capacity_providers: { main: { cluster_name: '${aws_ecs_cluster.main.name}', capacity_providers: ['FARGATE'] } },
      aws_cloudwatch_log_group: { tasks: { name: `/hypervibe/${input.prefix}/tasks`, retention_in_days: 30 } },
      aws_security_group: { tasks: { name: `${input.prefix}-tasks`, description: 'Hypervibe: outbound only', vpc_id: '${data.aws_vpc.default.id}',
        ingress: [...new Set(web.filter((service) => service.public).map(webPort))].sort((a, b) => a - b).map((port) => ({ description: 'Web traffic from the load balancer', from_port: port, to_port: port, protocol: 'tcp',
          cidr_blocks: ['${data.aws_vpc.default.cidr_block}'], ipv6_cidr_blocks: [], prefix_list_ids: [], security_groups: [], self: false })),
        egress: [{ description: 'Outbound', from_port: 0, to_port: 0, protocol: '-1', cidr_blocks: ['0.0.0.0/0'], ipv6_cidr_blocks: ['::/0'], prefix_list_ids: [], security_groups: [], self: false }] } },
      ...(Object.keys(definitions).length ? { aws_ecs_task_definition: definitions } : {}),
      ...(Object.keys(express).length ? { aws_ecs_express_gateway_service: express } : {}),
      ...(Object.keys(services).length ? { aws_ecs_service: services } : {}),
      ...(Object.keys(machines).length ? { aws_sfn_state_machine: machines } : {}),
      ...(Object.keys(schedules).length ? { aws_scheduler_schedule: schedules } : {}),
      ...(Object.keys(secrets).length ? { aws_secretsmanager_secret: secrets } : {}),
      ...(Object.keys(rules).length ? { aws_cloudwatch_event_rule: rules, aws_cloudwatch_event_target: targets } : {}),
    },
    ...(Object.keys(outputs).length ? { output: outputs } : {}),
  };
}

interface WakerParams {
  cluster: string; service: string; databaseArn: string; databaseName: string; secretArn: string; pendingWorkQuery: string;
  /** Public web services whose requests can queue work. */
  webServices?: string[];
  nextWorkAtQuery?: string; timer?: { name: string; roleArn: string; machineArn: string };
}

/**
 * The on-demand worker waker (Step Functions, JSONata). It counts pending work
 * only when the app could have queued some: the worker is running, a web
 * service had requests in the last five minutes, a scheduled job just finished
 * (an ECS event starts it), or the next-due timer fired. Otherwise it leaves the
 * database alone, because every count is activity that keeps a pausing
 * database awake. With nothing pending it moves the one-time timer to the next
 * due time. Any failure keeps one worker running (fails open).
 */
export function wakerDefinition(params: WakerParams): Record<string, unknown> {
  const desired = (count: number) => ({ Type: 'Task', Resource: 'arn:aws:states:::aws-sdk:ecs:updateService', End: true,
    Arguments: { Cluster: params.cluster, Service: params.service, DesiredCount: count } });
  const statement = (sql: string) => ({ ResourceArn: params.databaseArn, SecretArn: params.secretArn, Database: params.databaseName, Sql: sql });
  const keepOne = [{ ErrorEquals: ['States.ALL'], Next: 'KeepOne' }];
  const countOnFailure = [{ ErrorEquals: ['States.ALL'], Next: 'Count' }];
  const timed = Boolean(params.timer && params.nextWorkAtQuery);
  const webServices = params.webServices ?? [];
  const states: Record<string, unknown> = {
    Route: { Type: 'Choice', Choices: [{ Condition: '{% $states.input.force = true %}', Next: 'Count' }], Default: timed ? 'Running' : 'Count' },
    Count: { Type: 'Task', Resource: 'arn:aws:states:::aws-sdk:rdsdata:executeStatement', Arguments: statement(params.pendingWorkQuery),
      Output: '{% {"count": $states.result.Records[0][0].LongValue} %}', Next: 'Decide', Catch: keepOne },
    Decide: { Type: 'Choice', Choices: [{ Condition: '{% $states.input.count > 0 %}', Next: 'One' }], Default: timed ? 'NextAt' : 'Zero' },
    One: desired(1), Zero: desired(0), KeepOne: desired(1),
  };
  if (timed) {
    Object.assign(states, {
      // A running worker is counted every minute, so it stops once its work is done.
      Running: { Type: 'Task', Resource: 'arn:aws:states:::aws-sdk:ecs:describeServices', Next: 'IsRunning', Catch: countOnFailure,
        Arguments: { Cluster: params.cluster, Services: [params.service, ...webServices] },
        // The web services' target groups are read here because AWS creates them (ECS Express Mode).
        Output: `{% {"running": $states.result.Services[ServiceName = "${params.service}"].DesiredCount > 0, "groups": [$states.result.Services.LoadBalancers.TargetGroupArn]} %}` },
      IsRunning: { Type: 'Choice', Choices: [{ Condition: '{% $states.input.running = true %}', Next: 'Count' }], Default: webServices.length ? 'HasGroups' : 'Zero' },
      NextAt: { Type: 'Task', Resource: 'arn:aws:states:::aws-sdk:rdsdata:executeStatement', Next: 'HasNext', Catch: keepOne,
        Arguments: statement(`SELECT to_char(greatest(min(t)::timestamptz, now() + interval '1 minute') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') FROM (SELECT min(t) AS t FROM (${params.nextWorkAtQuery!.trim().replace(/;$/, '')}) AS next_work(t)) AS due HAVING min(t) IS NOT NULL`),
        Output: '{% {"at": $states.result.Records[0][0].StringValue} %}' },
      HasNext: { Type: 'Choice', Choices: [{ Condition: '{% $exists($states.input.at) %}', Next: 'Timer' }], Default: 'Zero' },
      Timer: { Type: 'Task', Resource: 'arn:aws:states:::aws-sdk:scheduler:updateSchedule', Next: 'Zero', Catch: keepOne,
        Arguments: {
          Name: params.timer!.name, ScheduleExpression: '{% "at(" & $states.input.at & ")" %}', ScheduleExpressionTimezone: 'UTC',
          FlexibleTimeWindow: { Mode: 'OFF' }, State: 'ENABLED', ActionAfterCompletion: 'NONE',
          Target: { Arn: params.timer!.machineArn, RoleArn: params.timer!.roleArn, Input: JSON.stringify({ force: true }) },
        } },
    });
    if (webServices.length) {
      Object.assign(states, {
        // An unreadable target group counts as activity, so work is never missed.
        HasGroups: { Type: 'Choice', Choices: [{ Condition: '{% $count($states.input.groups) > 0 %}', Next: 'Requests' }], Default: 'Count' },
        // Web requests are when new work is queued; the load balancer reports them without touching the database.
        Requests: { Type: 'Task', Resource: 'arn:aws:states:::aws-sdk:cloudwatch:getMetricData', Next: 'Busy', Catch: countOnFailure,
          Arguments: {
            StartTime: '{% $fromMillis($toMillis($now()) - 300000) %}', EndTime: '{% $now() %}',
            MetricDataQueries: '{% [$map($states.input.groups, function($arn, $index) { {"Id": "web" & $index, "MetricStat": {"Period": 60, "Stat": "Sum", "Metric": {"Namespace": "AWS/ApplicationELB", "MetricName": "RequestCountPerTarget", "Dimensions": [{"Name": "TargetGroup", "Value": "targetgroup/" & $substringAfter($arn, ":targetgroup/")}]}}} })] %}',
          },
          Output: '{% {"requests": $sum($states.result.MetricDataResults.Values) > 0} %}' },
        Busy: { Type: 'Choice', Choices: [{ Condition: '{% $states.input.requests = true %}', Next: 'Count' }], Default: 'Zero' },
      });
    }
  }
  return { QueryLanguage: 'JSONata', StartAt: 'Route', States: states };
}

interface QueueWakeParams {
  cluster: string;
  taskDefinition: string;
  securityGroup: string;
  /** Public web services to check before a 5-minute fallback runs when Aurora auto-pauses. */
  webServices?: string[];
}

/**
 * Queue-triggered on-demand worker wake state machine (Step Functions Express, JSONata).
 * Direct wakes from the app or finished scheduled jobs start one Fargate task immediately.
 * On the 5-minute fallback schedule, when Aurora auto-pauses and public web services exist,
 * it checks load balancer request metrics first so idle databases stay paused.
 */
export function queueWakeDefinition(params: QueueWakeParams): Record<string, unknown> {
  const webServices = params.webServices ?? [];
  const runOnFailure = [{ ErrorEquals: ['States.ALL'], Next: 'RunTask' }];
  const runTask = {
    Type: 'Task',
    Resource: 'arn:aws:states:::aws-sdk:ecs:runTask',
    Arguments: {
      Cluster: params.cluster,
      TaskDefinition: params.taskDefinition,
      LaunchType: 'FARGATE',
      Count: 1,
      NetworkConfiguration: {
        AwsvpcConfiguration: {
          Subnets: '__HV_SUBNETS__',
          SecurityGroups: [params.securityGroup],
          AssignPublicIp: 'ENABLED',
        },
      },
    },
    End: true,
  };
  if (!webServices.length) {
    return { QueryLanguage: 'JSONata', StartAt: 'RunTask', States: { RunTask: runTask } };
  }
  return {
    QueryLanguage: 'JSONata',
    StartAt: 'Route',
    States: {
      Route: {
        Type: 'Choice',
        Choices: [{ Condition: '{% $states.input.source = "fallback" %}', Next: 'WebGroups' }],
        Default: 'RunTask',
      },
      WebGroups: {
        Type: 'Task',
        Resource: 'arn:aws:states:::aws-sdk:ecs:describeServices',
        Next: 'HasGroups',
        Catch: runOnFailure,
        Arguments: { Cluster: params.cluster, Services: webServices },
        Output: '{% {"groups": [$states.result.Services.LoadBalancers.TargetGroupArn]} %}',
      },
      HasGroups: {
        Type: 'Choice',
        Choices: [{ Condition: '{% $count($states.input.groups) > 0 %}', Next: 'Requests' }],
        Default: 'RunTask',
      },
      Requests: {
        Type: 'Task',
        Resource: 'arn:aws:states:::aws-sdk:cloudwatch:getMetricData',
        Next: 'Busy',
        Catch: runOnFailure,
        Arguments: {
          StartTime: '{% $fromMillis($toMillis($now()) - 300000) %}',
          EndTime: '{% $now() %}',
          MetricDataQueries: '{% [$map($states.input.groups, function($arn, $index) { {"Id": "web" & $index, "MetricStat": {"Period": 60, "Stat": "Sum", "Metric": {"Namespace": "AWS/ApplicationELB", "MetricName": "RequestCountPerTarget", "Dimensions": [{"Name": "TargetGroup", "Value": "targetgroup/" & $substringAfter($arn, ":targetgroup/")}]}}} })] %}',
        },
        Output: '{% {"requests": $sum($states.result.MetricDataResults.Values) > 0} %}',
      },
      Busy: {
        Type: 'Choice',
        Choices: [{ Condition: '{% $states.input.requests = true %}', Next: 'RunTask' }],
        Default: 'Skip',
      },
      Skip: { Type: 'Succeed' },
      RunTask: runTask,
    },
  };
}
