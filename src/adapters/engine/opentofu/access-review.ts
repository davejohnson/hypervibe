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
};
function setting(value: unknown, path: string, mask = false): unknown {
  for (const key of path.split('.')) {
    if (mask && value === true) return true;
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Only closed, non-secret labels cross the private plan boundary. */
export function reviewedAccess(type: string, change: { before?: unknown; after?: unknown; after_unknown?: unknown; before_sensitive?: unknown; after_sensitive?: unknown }) {
  const facts: PlanFieldDiff[] = [];
  for (const [key, choices] of Object.entries(fields[type] ?? {})) {
    if (setting(change.before, key) === undefined && setting(change.after, key) === undefined && !setting(change.after_unknown, key, true)) continue;
    const label = (side: unknown, mask: unknown, unknown?: unknown) => {
      if (mask === true || setting(mask, key, true) || unknown === true || setting(unknown, key, true)) return 'unknown';
      if (side === null) return 'resource absent';
      const value = setting(side, key);
      return (typeof value === 'boolean' || typeof value === 'string') && Object.hasOwn(choices, String(value)) ? choices[String(value)]! : 'unknown';
    };
    facts.push({ field: key, from: label(change.before, change.before_sensitive), to: label(change.after, change.after_sensitive, change.after_unknown) });
  }
  return facts;
}

/** Older saved plans have no access projection. Only replay recognized reviewed fields. */
export function storedAccess(value: unknown): PlanFieldDiff[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(fact => {
    if (typeof fact?.field !== 'string') return [];
    const [type, resource, ...path] = fact.field.split('.');
    if (!resource || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(resource)) return [];
    const choices = fields[type]?.[path.join('.')];
    if (!choices) return [];
    const allowed = ['unknown', 'resource absent', ...Object.values(choices)];
    return allowed.includes(fact.from) && allowed.includes(fact.to)
      ? [{ field: fact.field, from: fact.from, to: fact.to }] : [];
  });
}
