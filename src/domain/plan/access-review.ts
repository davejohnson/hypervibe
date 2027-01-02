import type { PlanFieldDiff } from './plan.types.js';

type Choices = Record<string, string>;
const onOff = (on: string, off: string): Choices => ({ true: on, false: off });
export const accessFields: Record<string, Record<string, Choices>> = {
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
export const ABSENT = 'resource absent', EXISTING = 'existing access rule', ADDED = 'access rule added, details not reviewed',
  CHANGED = 'access rule changed, details not reviewed', UNREAD = 'changed to a value the review cannot read';
export const googleSignIn = { agent: 'Google sign-in service', enabled: 'Google sign-in required', disabled: 'Google sign-in turned off' } as const;

/**
 * What a resource type means for who can reach or read the app:
 * - `none`: nothing.
 * - `fields`: the settings listed in `accessFields` above, read value by value.
 * - `grant`: the whole resource is a permission Hypervibe routinely gives its own workloads. Shown, not asked.
 * - `ask`: the whole resource is a permission or opening the review cannot read. Creating or changing it needs approval.
 * - `{ ask: [...] }`: only these attributes are; changing one needs approval.
 * Every provider resource type named in the source must appear here (see access-review.test.ts).
 * A type missing at run time is treated as `ask`.
 */
export type AccessClass = 'none' | 'fields' | 'grant' | 'ask' | { ask: string[] };
const classed = (kind: AccessClass, names: string) => Object.fromEntries(names.trim().split(/\s+/).map(name => [name, kind]));
export const accessClasses: Record<string, AccessClass> = {
  ...classed('fields', Object.keys(accessFields).join(' ')),
  ...classed('grant', `google_project_iam_member google_dns_managed_zone_iam_member google_service_account_iam_member google_cloud_run_v2_job_iam_member google_artifact_registry_repository_iam_member
    google_cloud_run_v2_worker_pool_iam_member google_cloud_tasks_queue_iam_member google_kms_crypto_key_iam_member google_pubsub_topic_iam_member
    google_pubsub_subscription_iam_member google_sql_user aws_iam_role aws_iam_role_policy aws_iam_role_policy_attachment
    aws_iam_role_policy_attachments_exclusive aws_iam_role_policies_exclusive aws_s3_bucket_cors_configuration
    aws_s3_bucket_ownership_controls`),
  ...classed('ask', `aws_cloudfront_distribution azurerm_container_app_custom_domain azapi_resource_action google_iap_web_cloud_run_service_iam_member google_iap_settings
    google_compute_security_policy google_compute_backend_service google_compute_global_forwarding_rule google_compute_target_https_proxy google_compute_target_http_proxy google_compute_url_map
    google_compute_region_network_endpoint_group google_certificate_manager_certificate_map_entry
    google_iam_deny_policy google_iam_workload_identity_pool google_iam_workload_identity_pool_provider google_recaptcha_enterprise_key
    google_project_iam_custom_role aws_s3_bucket_policy aws_lambda_permission azurerm_postgresql_flexible_server_firewall_rule
    azurerm_federated_identity_credential azurerm_postgresql_flexible_server_active_directory_administrator`),
  aws_security_group: { ask: ['ingress', 'egress'] },
  aws_kms_key: { ask: ['policy'] },
  aws_ecs_service: { ask: ['network_configuration'] },
  aws_ecs_express_gateway_service: { ask: ['network_configuration'] },
  aws_ecr_repository: { ask: ['policy'] },
  google_cloud_run_v2_service: { ask: ['ingress', 'iap_enabled'] },
  google_redis_instance: { ask: ['authorized_network', 'auth_enabled', 'connect_mode'] },
  google_artifact_registry_repository: { ask: ['mode'] },
  azurerm_key_vault: { ask: ['access_policy', 'network_acls', 'public_network_access_enabled', 'rbac_authorization_enabled', 'enable_rbac_authorization'] },
  azurerm_container_registry: { ask: ['admin_enabled', 'public_network_access_enabled', 'anonymous_pull_enabled', 'network_rule_set'] },
  ...classed('none', `google_certificate_manager_certificate google_certificate_manager_certificate_map google_certificate_manager_dns_authorization google_compute_global_address
    aws_acm_certificate azurerm_container_app_environment_managed_certificate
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
    azurerm_subnet azurerm_user_assigned_identity azurerm_virtual_network cloudflare_dns_record cloudflare_email_routing_address
    cloudflare_email_routing_catch_all cloudflare_email_routing_dns cloudflare_email_routing_rule cloudflare_ruleset cloudflare_turnstile_widget cloudflare_zone
    google_billing_budget google_cloud_run_domain_mapping google_cloud_run_v2_job google_cloud_run_v2_worker_pool
    google_cloud_scheduler_job google_cloud_tasks_queue google_dns_managed_zone google_dns_record_set google_kms_crypto_key google_kms_key_ring
    google_monitoring_alert_policy google_monitoring_dashboard google_monitoring_notification_channel google_project
    google_project_service google_project_service_identity google_pubsub_subscription google_pubsub_topic
    google_secret_manager_secret google_service_account google_sql_database google_tags_location_tag_binding google_tags_tag_key
    google_tags_tag_value google_workflows_workflow`),
};
/** Provider-prefixed names in the source that are data sources, name prefixes or attributes, not resources. */
export const notResourceTypes = ['aws_caller_identity', 'aws_region', 'aws_subnets', 'aws_logs_configuration', 'aws_cloudwatch', 'aws_kms',
  'azurerm_client_config', 'azurerm_dns', 'azurerm_storage', 'google_application_credentials', 'google_client_openid_userinfo', 'google_cloud_run_v2', 'google_pubsub'];
/** Helper providers that create no cloud resource. */
const helperProviders = /^(?:random|time|null|tls|local|archive)_|^terraform_data$/;
export function accessClassOf(type: string): AccessClass {
  return accessClasses[type] ?? (helperProviders.test(type) ? 'none' : 'ask');
}

/** Older saved plans have no access projection. Only replay recognized reviewed fields. */
export function storedAccess(value: unknown): PlanFieldDiff[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(fact => {
    if (typeof fact?.field !== 'string') return [];
    const [type, resource, ...path] = fact.field.split('.');
    if (!type || !resource || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(resource)) return [];
    const kind = accessClassOf(type);
    const field = path.join('.');
    if ((type === 'google_cloud_run_v2_service' && field === 'iap_enabled' && fact.from === EXISTING
        && (fact.to === googleSignIn.enabled || fact.to === googleSignIn.disabled))
      || (type === 'google_cloud_run_v2_service_iam_member' && field === 'member' && fact.from === ABSENT && fact.to === googleSignIn.agent)) {
      return [{ field: fact.field, from: fact.from, to: fact.to }];
    }
    const choices = kind === 'fields' ? accessFields[type]?.[field] : undefined;
    const allowed = choices ? ['unknown', ABSENT, UNREAD, ...Object.values(choices)]
      : kind === 'none' || kind === 'fields' ? undefined
        : (typeof kind === 'object' ? kind.ask.includes(field) : field === 'access') ? [ABSENT, EXISTING, ADDED, CHANGED] : undefined;
    return allowed?.includes(fact.from) && allowed.includes(fact.to)
      ? [{ field: fact.field, from: fact.from, to: fact.to }] : [];
  });
}
