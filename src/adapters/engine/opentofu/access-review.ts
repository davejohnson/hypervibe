import type { PlanFieldDiff } from '../../../domain/plan/plan.types.js';

type Choices = Record<string, string>;
const onOff = (on: string, off: string): Choices => ({ true: on, false: off });
const fields: Record<string, Record<string, Choices>> = {
  azurerm_container_app: { 'ingress.0.external_enabled': onOff('internet ingress enabled', 'internal ingress only') },
  google_sql_database_instance: { 'settings.0.ip_configuration.0.ipv4_enabled': onOff('public database address enabled', 'public IPv4 address disabled') },
  google_cloud_run_v2_service_iam_member: {
    member: { allUsers: 'anyone on the internet', allAuthenticatedUsers: 'any authenticated Google identity' },
    role: { 'roles/run.invoker': 'permission to invoke this service' },
  },
  google_storage_bucket_iam_member: { member: { allUsers: 'anyone on the internet', allAuthenticatedUsers: 'any authenticated Google identity' },
    role: { 'roles/storage.objectViewer': 'permission to list and read objects', 'roles/storage.objectUser': 'permission to read and write objects',
      'roles/storage.objectAdmin': 'permission to manage objects', 'roles/storage.objectCreator': 'permission to create objects' } },
  google_secret_manager_secret_iam_member: { role: { 'roles/secretmanager.secretAccessor': 'permission to read this secret' } },
  azurerm_role_assignment: { role_definition_name: { 'Key Vault Secrets User': 'permission to read secret contents',
    'Storage Blob Data Contributor': 'permission to read and write blob data', 'Storage Blob Data Reader': 'permission to read blob data' } },
  azurerm_storage_container: { container_access_type: { private: 'anonymous reads disabled', blob: 'anonymous blob reads permitted at container level', container: 'anonymous blob reads and listing permitted at container level' } },
  azurerm_storage_account: { allow_nested_items_to_be_public: onOff('container settings may allow anonymous reads', 'account blocks anonymous container reads') },
  google_storage_bucket: { public_access_prevention: { enforced: 'public access prevention enforced', inherited: 'public access prevention inherited' } },
  aws_s3_bucket_public_access_block: Object.fromEntries(['block_public_acls', 'ignore_public_acls', 'block_public_policy', 'restrict_public_buckets']
    .map(key => [key, onOff('bucket safeguard enabled', 'bucket safeguard disabled')])),
  aws_rds_cluster_instance: { publicly_accessible: onOff('public database address enabled', 'private database address only') },
  azurerm_postgresql_flexible_server: { public_network_access_enabled: onOff('public database network enabled', 'public database network disabled') },
  aws_lambda_function_url: { authorization_type: { NONE: 'anyone on the internet may call this address', AWS_IAM: 'signed AWS callers only' } },
};
/** Labels that widen who can reach or read something. Creating a resource in one of these states needs approval. */
const open = new Set(['internet ingress enabled', 'public database address enabled', 'anyone on the internet', 'any authenticated Google identity',
  'anonymous blob reads permitted at container level', 'anonymous blob reads and listing permitted at container level',
  'container settings may allow anonymous reads', 'public access prevention inherited', 'bucket safeguard disabled',
  'public database network enabled', 'anyone on the internet may call this address']);
const ABSENT = 'resource absent', EXISTING = 'existing access rule', ADDED = 'access rule added, details not reviewed',
  CHANGED = 'access rule changed, details not reviewed', UNREAD = 'changed to a value the review cannot read';

/**
 * What a resource type means for who can reach or read the app:
 * - `none`: nothing.
 * - `fields`: the settings listed in `fields` above, read value by value.
 * - `grant`: the whole resource is a permission Hypervibe routinely gives its own workloads. Shown, not asked.
 * - `ask`: the whole resource is a permission or opening the review cannot read. Creating or changing it needs approval.
 * - `{ ask: [...] }`: only these attributes are; changing one needs approval.
 * Every provider resource type named in the source must appear here (see access-review.test.ts).
 * A type missing at run time is treated as `ask`.
 */
export type AccessClass = 'none' | 'fields' | 'grant' | 'ask' | { ask: string[] };
const classed = (kind: AccessClass, names: string) => Object.fromEntries(names.trim().split(/\s+/).map(name => [name, kind]));
export const accessClasses: Record<string, AccessClass> = {
  ...classed('fields', Object.keys(fields).join(' ')),
  ...classed('grant', `google_project_iam_member google_service_account_iam_member google_cloud_run_v2_job_iam_member
    google_cloud_run_v2_worker_pool_iam_member google_kms_crypto_key_iam_member google_pubsub_topic_iam_member
    google_pubsub_subscription_iam_member google_sql_user aws_iam_role aws_iam_role_policy aws_iam_role_policy_attachment
    aws_iam_role_policy_attachments_exclusive aws_iam_role_policies_exclusive aws_s3_bucket_cors_configuration
    aws_s3_bucket_ownership_controls`),
  ...classed('ask', `aws_cloudfront_distribution azurerm_container_app_custom_domain azapi_resource_action
    google_iam_deny_policy google_iam_workload_identity_pool google_iam_workload_identity_pool_provider
    google_project_iam_custom_role aws_s3_bucket_policy aws_lambda_permission azurerm_postgresql_flexible_server_firewall_rule
    azurerm_federated_identity_credential azurerm_postgresql_flexible_server_active_directory_administrator`),
  aws_security_group: { ask: ['ingress', 'egress'] },
  aws_kms_key: { ask: ['policy'] },
  aws_ecs_service: { ask: ['network_configuration'] },
  aws_ecs_express_gateway_service: { ask: ['network_configuration'] },
  aws_ecr_repository: { ask: ['policy'] },
  google_cloud_run_v2_service: { ask: ['ingress'] },
  google_redis_instance: { ask: ['authorized_network', 'auth_enabled', 'connect_mode'] },
  google_artifact_registry_repository: { ask: ['mode'] },
  azurerm_key_vault: { ask: ['access_policy', 'network_acls', 'public_network_access_enabled', 'rbac_authorization_enabled', 'enable_rbac_authorization'] },
  azurerm_container_registry: { ask: ['admin_enabled', 'public_network_access_enabled', 'anonymous_pull_enabled', 'network_rule_set'] },
  ...classed('none', `aws_acm_certificate azurerm_container_app_environment_managed_certificate
    aws_budgets_budget aws_cloudwatch_dashboard aws_cloudwatch_event_rule aws_cloudwatch_event_target
    aws_cloudwatch_log_group aws_cloudwatch_log_metric_filter aws_cloudwatch_metric_alarm aws_codebuild_project aws_db_subnet_group
    aws_ecr_lifecycle_policy aws_ecs_cluster aws_ecs_cluster_capacity_providers aws_ecs_task_definition aws_lambda_function
    aws_rds_cluster aws_rds_cluster_parameter_group aws_route53_record aws_route53_zone aws_s3_bucket
    aws_s3_bucket_lifecycle_configuration aws_s3_bucket_metric aws_s3_bucket_versioning aws_s3_object aws_scheduler_schedule
    aws_secretsmanager_secret aws_sfn_state_machine aws_vpc
    azurerm_consumption_budget_resource_group azurerm_container_app_environment azurerm_container_app_job
    azurerm_container_registry_task azurerm_dns_zone azurerm_key_vault_key azurerm_log_analytics_workspace
    azurerm_monitor_metric_alert azurerm_monitor_scheduled_query_rules_alert_v2 azurerm_portal_dashboard azurerm_private_dns_zone
    azurerm_private_dns_zone_virtual_network_link azurerm_private_endpoint azurerm_resource_group azurerm_storage_blob
    azurerm_subnet azurerm_user_assigned_identity azurerm_virtual_network cloudflare_dns_record cloudflare_zone
    google_billing_budget google_cloud_run_domain_mapping google_cloud_run_v2_job google_cloud_run_v2_worker_pool
    google_cloud_scheduler_job google_dns_managed_zone google_dns_record_set google_kms_crypto_key google_kms_key_ring
    google_monitoring_alert_policy google_monitoring_dashboard google_monitoring_notification_channel google_project
    google_project_service google_project_service_identity google_pubsub_subscription google_pubsub_topic
    google_secret_manager_secret google_service_account google_sql_database google_tags_location_tag_binding google_tags_tag_key
    google_tags_tag_value google_workflows_workflow`),
};
/** Provider-prefixed names in the source that are data sources, name prefixes or attributes, not resources. */
export const notResourceTypes = ['aws_caller_identity', 'aws_region', 'aws_subnets', 'aws_logs_configuration', 'aws_cloudwatch', 'aws_kms',
  'azurerm_client_config', 'azurerm_dns', 'azurerm_storage', 'google_client_openid_userinfo', 'google_cloud_run_v2', 'google_pubsub'];
/** Helper providers that create no cloud resource. */
const helperProviders = /^(?:random|time|null|tls|local|archive)_|^terraform_data$/;
function classOf(type: string): AccessClass {
  return accessClasses[type] ?? (helperProviders.test(type) ? 'none' : 'ask');
}

function setting(value: unknown, path: string, mask = false): unknown {
  for (const key of path.split('.')) {
    if (mask && value === true) return true;
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

type Change = { before?: unknown; after?: unknown; after_unknown?: unknown; before_sensitive?: unknown; after_sensitive?: unknown };
export interface AccessReview {
  facts: PlanFieldDiff[];
  /** True when this change may widen who can reach or read something and so needs its own approval. */
  approve: boolean;
}

/**
 * Only closed, non-secret labels cross the private plan boundary.
 * `changed` lists the attribute paths the engine reports as changing or unknown.
 */
export function reviewedAccess(type: string, change: Change, action = 'update', changed: Array<Array<string | number>> = []): AccessReview {
  const kind = classOf(type);
  if (kind === 'none' || action === 'noop' && kind !== 'fields') return { facts: [], approve: false };
  if (kind !== 'fields') {
    if (typeof kind === 'object') {
      const touched = action === 'update' || action === 'replace'
        ? kind.ask.filter(attribute => changed.some(path => path[0] === attribute)) : [];
      return { facts: touched.map(field => ({ field, from: EXISTING, to: CHANGED })), approve: touched.length > 0 };
    }
    const fact = action === 'create' || action === 'import' ? { field: 'access', from: ABSENT, to: ADDED }
      : action === 'delete' ? { field: 'access', from: EXISTING, to: ABSENT }
        : changed.length || action === 'replace' ? { field: 'access', from: EXISTING, to: CHANGED } : undefined;
    return { facts: fact ? [fact] : [], approve: kind === 'ask' && !!fact && fact.to !== ABSENT };
  }
  const facts: PlanFieldDiff[] = [];
  let approve = false;
  for (const [key, choices] of Object.entries(fields[type] ?? {})) {
    if (setting(change.before, key) === undefined && setting(change.after, key) === undefined && !setting(change.after_unknown, key, true)) continue;
    const label = (side: unknown, mask: unknown, unknown?: unknown) => {
      if (mask === true || setting(mask, key, true) || unknown === true || setting(unknown, key, true)) return 'unknown';
      if (side === null) return ABSENT;
      const value = setting(side, key);
      return (typeof value === 'boolean' || typeof value === 'string') && Object.hasOwn(choices, String(value)) ? choices[String(value)]! : 'unknown';
    };
    const from = label(change.before, change.before_sensitive);
    let to = label(change.after, change.after_sensitive, change.after_unknown);
    // Two values the review cannot read are not the same value. The engine says whether this setting moves.
    const steps = key.split('.');
    if (from === 'unknown' && to === 'unknown' && changed.some(path => path.every((step, index) => index >= steps.length || String(step) === steps[index]))) to = UNREAD;
    facts.push({ field: key, from, to });
    if (from === to || to === ABSENT) continue;
    // Opening something for the first time counts. So does a first value the review cannot read on a setting that can open.
    approve ||= from !== ABSENT || open.has(to) || (to === 'unknown' && Object.values(choices).some(choice => open.has(choice)));
  }
  return { facts, approve };
}

/** Older saved plans have no access projection. Only replay recognized reviewed fields. */
export function storedAccess(value: unknown): PlanFieldDiff[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(fact => {
    if (typeof fact?.field !== 'string') return [];
    const [type, resource, ...path] = fact.field.split('.');
    if (!type || !resource || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(resource)) return [];
    const kind = classOf(type);
    const field = path.join('.');
    const choices = kind === 'fields' ? fields[type]?.[field] : undefined;
    const allowed = choices ? ['unknown', ABSENT, UNREAD, ...Object.values(choices)]
      : kind === 'none' || kind === 'fields' ? undefined
        : (typeof kind === 'object' ? kind.ask.includes(field) : field === 'access') ? [ABSENT, EXISTING, ADDED, CHANGED] : undefined;
    return allowed?.includes(fact.from) && allowed.includes(fact.to)
      ? [{ field: fact.field, from: fact.from, to: fact.to }] : [];
  });
}
