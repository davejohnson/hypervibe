import { browserPermissionKey, clientPermission, type PlanReportAction } from '../domain/plan/plan-report.js';
import { resolveActionReviewFacts } from '../domain/plan/plan-review-facts.js';

export const lanes = ['Project setup', 'Identity and access', 'Public entry', 'App services', 'Data and storage', 'Outside services'] as const;
type Lane = typeof lanes[number];

export interface MapGroup {
  index: number;
  lane: Lane;
  title: string;
  icon: 'project' | 'api' | 'key' | 'identity' | 'storage' | 'database' | 'service';
  provider: string;
  actions: PlanReportAction[];
}

const providers: Record<string, string> = {
  gcp: 'Google Cloud', google: 'Google Cloud', cloudrun: 'Cloud Run', aws: 'AWS', azure: 'Azure',
  github: 'GitHub', railway: 'Railway', cloudflare: 'Cloudflare', stripe: 'Stripe', sendgrid: 'SendGrid',
};

const googleApis: Record<string, string> = {
  artifactregistry: 'Artifact Registry', cloudbuild: 'Cloud Build', cloudresourcemanager: 'Resource Manager',
  cloudscheduler: 'Cloud Scheduler', compute: 'Compute Engine', iam: 'Identity and Access Management',
  iamcredentials: 'Service Account Credentials', logging: 'Cloud Logging', monitoring: 'Cloud Monitoring',
  run: 'Cloud Run', secretmanager: 'Secret Manager', serviceusage: 'Service Usage', sqladmin: 'Cloud SQL Admin', cloudsql: 'Cloud SQL',
  storage: 'Cloud Storage', workflows: 'Workflows',
};

const namedResourceKinds = new Set(['service', 'database', 'cache', 'volume', 'domain', 'queue']);

function serviceAccountShortId(member: string | undefined): string | undefined {
  if (!member?.startsWith('serviceAccount:')) return undefined;
  const email = member.slice('serviceAccount:'.length);
  const at = email.indexOf('@');
  if (at <= 0) return undefined;
  const accountId = email.slice(0, at);
  return /^[a-z][a-z0-9-]{5,29}$/.test(accountId) ? accountId : undefined;
}

export function secretReader(action: PlanReportAction): string | undefined {
  const { kind, id, name, provider } = action;
  const prefix = 'secret-runtime-access:' + name;
  if (kind !== 'secret') return;
  if (id === prefix) {
    if (provider !== 'gcp') return 'the app';
    const grant = resolveActionReviewFacts(action).secretGrant;
    return serviceAccountShortId(grant?.after ?? grant?.before) ?? 'the app';
  }
  if (provider !== 'gcp' || !id.startsWith(prefix + ':')) return;
  const account = id.slice(prefix.length + 1);
  if (/^hv-[a-z0-9-]{1,18}-[a-f0-9]{8}$/.test(account)) return account;
}

export function isSecretReadPermission(action: PlanReportAction): boolean {
  return secretReader(action) !== undefined;
}

export function databaseLoginScope(action: PlanReportAction): 'server' | 'database' | undefined {
  if (action.id === 'database-host:logins' && action.kind === 'environment' && action.provider === 'gcp'
    && (action.type === 'update' || action.type === 'destroy')) return 'server';
  if (action.id === 'database-login:postgres' && action.kind === 'secret' && action.type === 'create'
    && (action.provider === 'aws' || action.provider === 'azure')) return 'database';
}

export function isDatabaseHostAccess(action: PlanReportAction): boolean {
  return action.kind === 'project' && action.provider === 'gcp' && action.type === 'update'
    && action.id.startsWith('database-host-access:');
}

function isAppIdentity(action: PlanReportAction): boolean {
  return action.kind === 'service' && action.id === 'identity:runtime';
}

export function isNamedResource(action: PlanReportAction): boolean {
  return namedResourceKinds.has(action.kind) && !isAppIdentity(action) && !setupResource(action);
}

export function humanize(value: string): string {
  const words = value.trim().replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function providerName(value: string): string {
  return Object.hasOwn(providers, value) ? providers[value] : humanize(value);
}

export function actionTitle(action: PlanReportAction): string {
  if (browserPermissionKey(action)) return 'Browser access';
  const reader = secretReader(action);
  if (reader) return reader === 'the app' ? `App read access to ${action.name}` : `${reader} read access to ${action.name}`;
  if (isAppIdentity(action)) return 'App runtime identity';
  const facts = resolveActionReviewFacts(action);
  if (facts.googleApiService) {
    const api = facts.googleApiService;
    return `${Object.hasOwn(googleApis, api) ? googleApis[api] : humanize(api)} API`;
  }
  // The full grant (principal, role and target) stays in the action detail.
  if (facts.googleIamLabel) {
    const { product, roleName } = facts.googleIamLabel;
    const label = Object.hasOwn(googleApis, product) ? googleApis[product] : humanize(product);
    return `${label} · ${humanize(roleName)}`;
  }
  return action.name;
}

type GroupDescription = Pick<MapGroup, 'lane' | 'title' | 'icon'>;

type SetupResource = GroupDescription & { subject: string; operation?: 'permission' | 'api' | 'zone' };

// A setup label can describe an entire operation. Only the resource address identifies
// what changes. Older reports sometimes carry it in the action ID alone.
export function setupResource(action: PlanReportAction): SetupResource | undefined {
  if (action.kind === 'project') {
    if (action.id === 'project:' + action.provider || action.id === 'project:' + action.provider + ':previous-destroy') return;
  } else if (!/^(?:project-setup|artifact-repository):/.test(action.id)) return;
  const fallback: SetupResource = { lane: lanes[0], title: 'Project setup', icon: 'project', subject: 'a project setting' };
  if (action.provider !== 'gcp' || action.addresses.length > 1) return fallback;
  const address = action.addresses[0] ?? action.id.replace(/^project-setup:/, '');
  const type = /^([a-z_]+)[.:]/.exec(address)?.[1];
  const access = (title: string, subject: string): SetupResource => ({
    lane: lanes[1], title, icon: 'key', subject, operation: type?.endsWith('_member') ? 'permission' : undefined,
  });
  if (browserPermissionKey(action)) return access('Browser access', 'browser access');
  const client = clientPermission(action);
  if (client?.kind === 'desktop') return access('Desktop sign-in', 'desktop sign-in settings');
  if (client?.kind === 'probe') return access('Worker health checks', 'health check access');
  switch (type) {
    case 'google_dns_managed_zone': return { lane: lanes[0], title: 'Cloud DNS', icon: 'project', subject: 'a DNS zone for ' + action.name, operation: 'zone' };
    case 'google_project_service': return { lane: lanes[0], title: 'Cloud APIs', icon: 'api', operation: 'api', subject: 'a Google Cloud API' };
    case 'google_storage_bucket': return { lane: 'Data and storage', title: 'Storage', icon: 'storage', subject: 'a storage bucket' };
    case 'google_project_iam_custom_role': return { lane: lanes[1], title: 'Project roles', icon: 'key', subject: 'a project role' };
    case 'google_project_service_identity':
    case 'google_service_account': return { lane: lanes[1], title: 'Service accounts', icon: 'identity', subject: 'a Google service account' };
    case 'google_artifact_registry_repository': return { lane: 'Data and storage', title: 'Artifact Registry', icon: 'storage', subject: 'an image repository' };
    case 'google_project': return { ...fallback, title: 'Cloud project', subject: 'the Google Cloud project' };
  }
  if (/^google_project_iam_(member|binding|policy)$/.test(type ?? '')) return access('Project permissions', 'project access');
  if (/^google_service_account_iam_(member|binding|policy)$/.test(type ?? '')) return access('Service account permissions', 'service account access');
  if (/^google_storage_bucket_iam_(member|binding|policy)$/.test(type ?? '')) return access('Bucket permissions', 'bucket access');
  return fallback;
}

function describe(action: PlanReportAction): GroupDescription {
  const setup = (title: string, icon: MapGroup['icon']): GroupDescription => ({ lane: lanes[0], title, icon });
  const access = (title: string, icon: MapGroup['icon']): GroupDescription => ({ lane: lanes[1], title, icon });
  const store = (title: string, icon: MapGroup['icon']): GroupDescription => ({ lane: 'Data and storage', title, icon });
  const app = (title: string): GroupDescription => ({ lane: 'App services', title, icon: 'service' });
  if (databaseLoginScope(action) || isDatabaseHostAccess(action)) return access('Database access', 'key');
  const resource = setupResource(action);
  if (resource) return resource;
  if (isSecretReadPermission(action)) return access('Secret permissions', 'key');
  if (isAppIdentity(action)) return access('App identity and permissions', 'identity');
  switch (action.kind) {
    case 'project': return setup('Cloud project', 'project');
    case 'environment': return setup('Environment', 'project');
    case 'secret': return access('Secrets', 'key');
    case 'database': return store('Databases', 'database');
    case 'cache': return store('Caches', 'database');
    case 'storage': return store('Storage', 'storage');
    case 'volume': return store('Volumes', 'storage');
    case 'queue': return store('Queues', 'storage');
    case 'service': return app('App services');
    case 'domain': return { lane: 'Public entry', title: 'Domains', icon: 'service' };
    case 'email': case 'payment': return { lane: 'Outside services', title: humanize(action.kind), icon: 'service' };
    case 'repo': return setup('Repositories', 'project');
    case 'ci': return app('Build and release');
    default: return app(humanize(action.kind));
  }
}

export function buildReportMap(actions: PlanReportAction[]) {
  const groups: MapGroup[] = [];
  const byCategory = new Map<string, MapGroup>();
  const groupByAction = new Map<PlanReportAction, MapGroup>();
  const groupById = new Map<string, MapGroup | null>();
  for (const action of actions) {
    const description = describe(action);
    // Keep named app resources distinct, so connections such as web → database
    // are visible. The many APIs and IAM grants of project setup stay grouped.
    const name = isNamedResource(action) ? action.name : '';
    const category = JSON.stringify([action.provider, description.lane, description.title, name]);
    let group = byCategory.get(category);
    if (!group) {
      group = { ...description, index: groups.length, provider: action.provider, actions: [] };
      groups.push(group);
      byCategory.set(category, group);
    }
    group.actions.push(action);
    groupByAction.set(action, group);
    groupById.set(action.id, groupById.has(action.id) ? null : group);
  }
  // Wires represent only dependencies between actions in different groups.
  // The review list retains same-group and unresolved dependency IDs verbatim.
  const edges = new Map<string, { from: number; to: number }>();
  for (const group of groups) {
    for (const action of group.actions) {
      for (const id of action.dependsOn) {
        const prerequisite = groupById.get(id);
        if (prerequisite && prerequisite !== group) {
          edges.set(`${prerequisite.index}-${group.index}`, { from: prerequisite.index, to: group.index });
        }
      }
    }
  }
  return { groups, groupByAction, edges: [...edges.values()] };
}
