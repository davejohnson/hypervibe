import { ABSENT } from '../domain/plan/access-review.js';
import {
  PLAIN_ENGINE_ADDRESS,
  engineGroupActionType,
  type EnginePlannedOperation,
  type MutatingEngineOperation,
} from '../domain/plan/engine-operations.js';
import { engineKey, secretEngineKey, storageEngineKey } from '../domain/plan/engine-resource-keys.js';
import type { PlanReportAction } from '../domain/plan/plan-report.js';
import { resolveActionReviewFacts } from '../domain/plan/plan-review-facts.js';
import { secretReader } from './plan-report-map.js';

type Subjects = Readonly<Record<string, string>>;

function verifiedEngineOperations(action: PlanReportAction): readonly EnginePlannedOperation[] | undefined {
  if (!action.verified) return undefined;
  const operations = resolveActionReviewFacts(action).engineOperations;
  if (!operations?.length) return undefined;
  if (action.addresses.length && action.addresses.length !== operations.length) return undefined;
  const seen = new Set<string>();
  for (const [index, entry] of operations.entries()) {
    if (!PLAIN_ENGINE_ADDRESS.test(entry.address) || seen.has(entry.address)) return undefined;
    if (action.addresses.length && action.addresses[index] !== entry.address) return undefined;
    seen.add(entry.address);
  }
  return operations;
}

/** A bucket grant names its intended service. The exact IAM member may be missing from the saved review. */
export function bucketGrantTitle(action: PlanReportAction, actions: PlanReportAction[] = []) {
  const facts = resolveActionReviewFacts(action);
  const grantsObjectReadWrite = facts.fieldChanges.some(change =>
    change.kind === 'access' && change.from === ABSENT && change.to === 'permission to read and write objects');
  if (action.provider !== 'gcp' || action.kind !== 'storage' || action.type !== 'create'
    || action.id !== 'storage:' + action.name || !grantsObjectReadWrite) return;
  const operations = verifiedEngineOperations(action);
  if (operations?.length !== 1 || operations[0]!.operation !== 'create') return;
  const { address } = operations[0]!;
  if (!/^google_storage_bucket_iam_member\.\w+$/.test(address)) return;
  const prefix = 'google_storage_bucket_iam_member.' + storageEngineKey(action.name) + '_service_';
  const targets = actions.filter(a => a.provider === 'gcp' && a.kind === 'service' && a.id === 'service:' + a.name
    && /^[a-z][a-z0-9_-]*$/i.test(a.name) && address === prefix + engineKey(a.name));
  return targets.length === 1
    ? `Give the ${targets[0].name} access to files in “${action.name}”` : `Grant access to files in “${action.name}”`;
}

const googleDatabase = {
  'google_sql_database_instance.db': 'the PostgreSQL server',
  'google_sql_database.app': 'the app’s PostgreSQL database',
  'google_sql_user.worker_waker': 'the database login used to check for background work',
};
const awsDatabase = {
  'aws_rds_cluster.postgres': 'the PostgreSQL database cluster',
  'aws_rds_cluster_instance.postgres': 'the server that runs PostgreSQL',
  'aws_rds_cluster_parameter_group.postgres': 'the settings for the database cluster',
  'aws_db_subnet_group.postgres': 'the list of networks where the database can run',
  'aws_security_group.postgres': 'the firewall rules for database connections',
};
const azureDatabase = {
  'azurerm_postgresql_flexible_server.postgres': 'the PostgreSQL server',
  'azurerm_postgresql_flexible_server_active_directory_administrator.deploy': 'the deployment account’s database administrator permission',
  'azurerm_private_endpoint.postgres': 'the private network connection to the database',
};

function subjectsFor({ id, kind, name, provider, reason }: PlanReportAction): Subjects | undefined {
  if (kind === 'database') {
    if (provider === 'gcp' && id === 'database:postgres' && name === 'postgres') return googleDatabase;
    if (provider === 'aws' && ['database:cluster', 'shared:database'].includes(id) && name === 'postgres') return awsDatabase;
    if (provider === 'azure' && id === 'database:postgres' && name === 'dedicated database server') return azureDatabase;
    if (provider === 'azure' && id === 'shared:database' && name === 'shared database server') return {
      ...azureDatabase, 'azurerm_postgresql_flexible_server_firewall_rule.public': 'the database firewall rule for public connections',
    };
  }
  const reader = secretReader({ id, kind, name, provider, reason });
  if (reader && provider === 'gcp' && /^[a-z0-9_-]{1,255}$/i.test(name)) {
    const key = id.slice('secret-runtime-access:'.length);
    return { ['google_secret_manager_secret_iam_member.' + secretEngineKey(key)]: 'permission for ' + reader + ' to read this secret' };
  }
  if (kind !== 'service') return;
  if (id === 'identity:runtime' && name === 'runtime') {
    if (provider === 'aws') return {
      'aws_iam_role.runtime': 'the account the app runs as',
      'aws_iam_role_policy.runtime': 'the rules for what the app’s account can access',
    };
    if (provider === 'azure') return {
      'azurerm_user_assigned_identity.runtime': 'the account the app runs as',
      'azurerm_role_assignment.runtime_pull': 'permission for the app to read its container images',
      'azurerm_role_assignment.runtime_ci_pull': 'permission for the app to read images built for this environment',
      'azurerm_role_assignment.runtime_storage': 'permission for the app to read and write its files',
    };
  }
  if (id !== 'service:' + name || !/^[a-z][a-z0-9_-]{0,127}$/i.test(name)) return;
  const key = engineKey(name);
  if (provider === 'gcp') return {
    ['google_cloud_run_v2_service.' + key]: 'the service that runs the app',
    ['google_cloud_run_v2_service_iam_member.' + key + '_public']: 'the rule for who can call the app service',
    ['google_cloud_run_v2_service_iam_member.' + key + '_iap']: 'permission for Google to forward signed-in browser requests',
    ['google_cloud_run_v2_service_iam_member.' + key + '_invoker']: 'permission for the wake queue to invoke the worker service',
    ['google_cloud_run_v2_worker_pool.' + key]: 'the pool of background workers',
    ['google_cloud_tasks_queue.' + key + '_wake']: 'the Cloud Tasks wake queue for the worker',
    ['google_cloud_tasks_queue_iam_member.' + key + '_enqueuer_runtime']: 'permission to enqueue worker wakes',
    ['google_cloud_scheduler_job.' + key + '_fallback']: 'the 5-minute fallback schedule for waking the worker',
    ['google_cloud_run_v2_job.' + key]: 'the job that runs the app’s code',
    ['google_cloud_scheduler_job.' + key + '_schedule']: 'the schedule for starting the job',
    ['google_cloud_run_v2_job_iam_member.' + key + '_invoker']: 'permission to start the scheduled job',
    ['google_workflows_workflow.' + key + '_waker']: 'the workflow that starts and stops the worker as work arrives',
    ['google_cloud_scheduler_job.' + key + '_waker']: 'the schedule for checking whether a worker is needed',
    ['google_cloud_run_v2_worker_pool_iam_member.' + key + '_waker']: 'permission used to start and stop the worker',
  };
  if (provider === 'aws') return {
    ['aws_ecs_service.' + key]: 'the service that runs the app',
    ['aws_ecs_express_gateway_service.' + key]: 'the service that handles web requests',
    ['aws_ecs_task_definition.' + key]: 'the instructions AWS uses to run the app container',
    ['aws_scheduler_schedule.' + key]: 'the schedule for starting the job',
    ['aws_sfn_state_machine.' + key + '_wake']: 'the Step Functions wake doorbell for the worker',
    ['aws_scheduler_schedule.' + key + '_fallback']: 'the 5-minute fallback schedule for waking the worker',
    ['aws_cloudwatch_event_target.' + key + '_wake']: 'the scheduled-job completion trigger for waking the worker',
  };
  if (provider === 'azure') return {
    ['azurerm_container_app.' + key]: 'the service that runs the app',
    ['azurerm_container_app_job.' + key]: 'the job that runs the app’s code',
    ['azurerm_container_app_job.' + key + '_fallback']: 'the 5-minute fallback schedule for waking the worker',
  };
}

const verbs = { create: 'Create', update: 'Update', delete: 'Remove', replace: 'Replace' } as const;
type Operation = keyof typeof verbs | 'adopt' | 'adopt-update';
interface Component {
  address: string;
  subject?: string;
  operation: Operation;
  deletionWarning?: string;
}

export function componentEffects(components: Component[], action: PlanReportAction): string[] {
  const effects: string[] = [];
  for (const component of components) {
    if (component.subject) effects.push(componentEffect(component, component.subject, action));
  }
  const remaining = components.length - effects.length;
  if (remaining) effects.push(remaining === 1 ? 'This step includes one other cloud change.' : 'This step includes ' + remaining + ' other cloud changes.');
  return effects;
}

function componentEffect({ address, operation, deletionWarning }: Component, subject: string, action: PlanReportAction): string {
  if (operation === 'delete' && action.type === 'destroy') {
    if (address.startsWith('aws_ecs_express_gateway_service.')) {
      return `Visitors will no longer be able to reach “${action.name}” at its web address.`;
    }
    if (address.startsWith('google_cloud_run_v2_service.') || address.startsWith('azurerm_container_app.') || address.startsWith('aws_ecs_service.')) {
      return `The “${action.name}” service will stop running. Any requests still sent to it will fail.`;
    }
  }
  if (operation === 'adopt-update') return 'Bring ' + subject + ' under Hypervibe management and update its settings.';
  if (operation === 'adopt') return 'Bring ' + subject + ' under Hypervibe management.';
  if (deletionWarning) {
    const change = operation === 'delete' ? 'Remove ' + subject + ' from Hypervibe’s configuration.' : 'Set up a replacement for ' + subject + '.';
    return change + ' ' + deletionWarning;
  }
  const permission = /^(?:google_\w+_iam_member|azurerm_role_assignment)\./.test(address);
  const verb = operation === 'create' && permission ? 'Grant' : verbs[operation];
  return verb + ' ' + subject + '.';
}

/** Describe engine component changes from structured operations (or the legacy compatibility parser). */
export function describeCloudChanges(action: PlanReportAction): { components: Component[]; title?: string } | undefined {
  const operations = verifiedEngineOperations(action);
  if (!operations) return;
  if (action.provider === 'gcp' && action.kind === 'service') {
    const service = /^(?:iap-invoker|service):([a-z][a-z0-9_-]{0,127})$/i.exec(action.id)?.[1];
    if (service) {
      const key = engineKey(service);
      const only = (operation: MutatingEngineOperation, address: string) =>
        operations.length === 1 && operations[0]!.operation === operation && operations[0]!.address === address;
      if (action.type === 'create' && action.id === 'iap-invoker:' + service && action.name === 'Google sign-in for ' + service
          && only('create', 'google_cloud_run_v2_service_iam_member.' + key + '_iap')) {
        return { title: 'Add permission for Google sign-in on “' + service + '”', components: [] };
      }
      const address = 'google_cloud_run_v2_service.' + key;
      if (action.type === 'update' && action.id === 'service:' + service && action.name === service && only('update', address)
          && action.fields.includes(address + '.iap_enabled')
          && action.fields.every(field => field === address + '.iap_enabled' || field === 'google_cloud_run_v2_service.iap_enabled')) {
        return { title: 'Change Google sign-in for “' + service + '”', components: [] };
      }
    }
  }
  const subjects = subjectsFor(action);
  if (!subjects) return;

  const components: Component[] = [];
  let deletesWebService = false;
  for (const entry of operations) {
    const { address } = entry;
    const operation: Operation = entry.operation === 'import'
      ? (entry.updateOnImport ? 'adopt-update' : 'adopt')
      : entry.operation;
    const subject = Object.hasOwn(subjects, address) ? subjects[address] : undefined;
    // Older declarations used the same addresses with different deletion policies.
    const resource = address === 'google_sql_user.worker_waker' ? 'login' : address === 'google_sql_database.app' ? 'database' : undefined;
    const deletionWarning = resource && (operation === 'delete' || operation === 'replace')
      ? 'The review omits the setting that determines whether this also deletes the existing ' + resource + '.' : undefined;
    components.push({ address, subject, operation, deletionWarning });
    if (subject && operation === 'delete' && address.startsWith('aws_ecs_express_gateway_service.')) deletesWebService = true;
  }

  // translateEnginePlan ranks the whole group. A delete plus a create is a replacement
  // even when the two operations refer to different components.
  if (action.type !== engineGroupActionType(operations) || !components.some(component => component.subject)) return;
  return { components, ...(action.type === 'destroy' && deletesWebService && { title: `Delete the “${action.name}” web service` }) };
}
