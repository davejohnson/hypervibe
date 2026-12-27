import { accessClasses, storedAccess } from './access-review.js';
import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';

type Field = Record<string, unknown>;
type Format = (value: unknown) => string | undefined;
type Setting = readonly [label: string, format?: Format];

function integer(min: number, max: number, unit = ''): Format {
  return value => {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value))) return;
    const number = Number(value);
    if (Number.isSafeInteger(number) && number >= min && number <= max) return String(number) + unit;
  };
}

function choices(labels: Record<string, string>): Format {
  return value => {
    if (typeof value !== 'string' && typeof value !== 'boolean') return;
    const key = String(value);
    return Object.hasOwn(labels, key) ? labels[key] : undefined;
  };
}

const onOff = choices({ true: 'on', false: 'off' });
const servicePort: Setting = ['the port the service listens on', integer(1, 65535)];
const copies = integer(0, 10000);
const minimum: Setting = ['the minimum number of running copies', copies];
const maximum: Setting = ['the maximum number of running copies', copies];
const running: Setting = ['the number of running copies', copies];
const queueDeadline: Setting = ['the time a worker has to acknowledge a queue message', integer(10, 600, ' seconds')];

const native: Record<string, Record<string, Setting>> = {
  service: {
    startCommand: ['the command that starts the service'], releaseCommand: ['the command run before a release'],
    healthCheckPath: ['the address used to check the service’s health'], cronSchedule: ['when the scheduled job runs'],
    runtime: ['the software and build settings used to run the app'], cacheNetwork: ['the network the service uses to reach its cache'],
    deploySource: ['the source used to deploy the service'],
    public: ['service access', choices({ true: 'public', false: 'private' })],
    workloadKind: ['the type of service', choices({ web: 'a web service', worker: 'a background worker', cron: 'a scheduled job' })],
  },
  queue: { ackDeadlineSeconds: queueDeadline },
  domain: { 'dns:proxied': ['whether traffic goes through the DNS provider’s proxy', onOff] },
  cache: {
    region: ['the region where the cache runs'], network: ['the cache network'], subnetwork: ['the cache subnet'],
    size: ['the cache size'], tier: ['the cache service tier'],
  },
  ios: {
    publicLinkEnabled: ['public invitations to the beta test', onOff],
    publicLinkLimit: ['the maximum number of testers who can use the public invitation', integer(1, 10000)],
    feedbackEnabled: ['tester feedback', onOff], hasAccessToAllBuilds: ['tester access to all builds', onOff],
  },
};

// Engine plan records normally contain only a changed path. A map key, environment
// value or packed container definition can contain secrets, so never echo an unfamiliar path.
const engine: Record<string, Setting> = {
  'google_project.billing_account': ['the account that pays for this Google Cloud project'],
  'google_project_service.service': ['the Google Cloud API enabled for this project'],
  'aws_ecs_service.desired_count': running,
  'aws_ecs_express_gateway_service.scaling_target.*.min_task_count': minimum,
  'aws_ecs_express_gateway_service.scaling_target.*.max_task_count': maximum,
  'aws_ecs_task_definition.container_definitions': ['the container settings used to run the app'],
  'azurerm_container_app.ingress.*.target_port': servicePort,
  'azurerm_container_app.template.*.min_replicas': minimum, 'azurerm_container_app.template.*.max_replicas': maximum,
  'google_cloud_run_v2_service.template.*.scaling.*.min_instance_count': minimum,
  'google_cloud_run_v2_service.template.*.scaling.*.max_instance_count': maximum,
  'google_cloud_run_v2_worker_pool.scaling.*.manual_instance_count': running,
  'google_cloud_run_v2_worker_pool.template.*.service_account': ['the Google account the worker runs as'],
  'google_cloud_run_v2_service.template.*.service_account': ['the Google account the service runs as'],
  'google_cloud_run_v2_job.template.*.template.*.service_account': ['the Google account the job runs as'],
  'google_pubsub_subscription.ack_deadline_seconds': queueDeadline,
  'google_redis_instance.memory_size_gb': ['the memory available to the cache'],
  'google_sql_database_instance.database_version': ['the database software version'],
  'google_sql_database_instance.settings.*.disk_size': ['the database disk size'],
  'google_sql_database_instance.settings.*.tier': ['the computing capacity of the database'],
};

const containerPrefix = /^(?:google_cloud_run_v2_(?:service|job|worker_pool)\.(?:template\.\*\.){1,2}containers\.\*|azurerm_container_app(?:_job)?\.template\.\*\.container\.\*|aws_ecs_express_gateway_service\.primary_container\.\*)\./;
const container: Record<string, Setting> = {
  image: ['the image used to run the app'],
  command: ['the command used to run the app'], 'command.*': ['the command used to run the app'],
  args: ['the arguments passed to the app'], 'args.*': ['the arguments passed to the app'],
  container_port: servicePort, 'ports.*.container_port': servicePort,
  cpu: ['the computing power available to each copy'], 'resources.*.limits.cpu': ['the computing power available to each copy'],
  memory: ['the memory available to each copy'], 'resources.*.limits.memory': ['the memory available to each copy'],
  'resources.*.cpu_idle': ['whether the service keeps its CPU between requests'],
};

function settingFor(kind: string, field: string): Setting | undefined {
  if (Object.hasOwn(native, kind) && Object.hasOwn(native[kind], field)) return native[kind][field];
  const path = field.replace(/\.\d+(?=\.|$)/g, '.*');
  if (Object.hasOwn(engine, path)) return engine[path];
  const prefix = containerPrefix.exec(path);
  if (!prefix) return;
  const leaf = path.slice(prefix[0].length);
  if (Object.hasOwn(container, leaf)) return container[leaf];
  if (/^(?:env|environment|secret)\.\*\.(?:name|value|secret_name|value_from|value_source\.\*\.secret_key_ref\.\*\.(?:secret|version))$/.test(leaf)) {
    return ['the app’s environment variables'];
  }
}

function describeSetting([label, format]: Setting, item: Field): string {
  const before = Object.hasOwn(item, 'from') ? item.from : item.before;
  const after = Object.hasOwn(item, 'to') ? item.to : item.after;
  const from = format?.(before);
  const to = format?.(after);
  if (from !== undefined && to !== undefined && from !== to) return 'Change ' + label + ' from ' + from + ' to ' + to + '.';
  if (before === undefined && to !== undefined) return 'Set ' + label + ' to ' + to + '.';
  return 'Change ' + label + '.';
}

interface ReviewedField {
  description: string;
  /** OpenTofu emits both the changed path and a qualified copy with reviewed access labels. */
  alsoDescribes?: string;
}

/** Display only known settings. Old saved actions may contain unrestricted strings in either value. */
export function reportField(kind: string, item: Field): ReviewedField | undefined {
  const field = item.field;
  if (typeof field !== 'string' || field.length > 512) return;
  if (/^env:[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(field)) {
    const remove = (item.from === 'present' && item.to === 'absent') || item.after === null;
    return { description: (remove ? 'Remove the ' : 'Update the ') + redactSensitiveString(field.slice(4)) + ' environment variable.' };
  }
  const setting = settingFor(kind, field);
  if (setting) return { description: describeSetting(setting, item) };

  // Reuse the existing closed vocabulary for provider-reviewed access changes. Addresses
  // from unknown schemas and their values are ineligible for display.
  const [providerType] = field.split('.', 1);
  if (!Object.hasOwn(accessClasses, providerType)) return;
  const [access] = storedAccess([item]);
  if (access?.from && access.to && access.from !== access.to) {
    const plain = (label: string) => label === 'internal ingress only' ? 'internal traffic only'
      : label === 'internet ingress enabled' ? 'accepting internet traffic' : label;
    const [type, , ...path] = field.split('.');
    return { description: 'Change access from ' + plain(access.from) + ' to ' + plain(access.to) + '.',
      alsoDescribes: [type, ...path].join('.') };
  }
}
