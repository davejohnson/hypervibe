import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { gcpBootstrapServiceAccountEmail } from '../gcp-identities.js';
import { ciReleaseIdentity } from './gcp-ci.backend.js';
import type { EngineConfiguration, EngineStateIdentity } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { GcpDatabaseHost } from '../../../../domain/services/gcp-database-location.js';

export interface DatabaseHostAccessTarget {
  projectId: string;
  environmentId: string;
  consumerProjectId: string;
  region: string;
  hostEnvironment: GcpDatabaseHost;
  runtimeServiceAccountEmail: string;
  clientAccounts: string[];
  onDemand: boolean;
}

const resourceType = 'google_project_iam_member';
const projectId = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const digest = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const roles = ['roles/cloudsql.client', 'roles/cloudsql.instanceUser'] as const;
const conditionSchema = z.object({ title: z.string(), expression: z.string(), description: z.string().default('') });
const grantSchema = z.object({ project: z.string(), role: z.enum(roles), member: z.string(), condition: z.array(conditionSchema).length(1) });
export type DatabaseHostGrant = z.infer<typeof grantSchema>;
export type DatabaseHostGrants = Record<string, DatabaseHostGrant>;

function key(target: DatabaseHostAccessTarget) {
  return digest([target.projectId, target.environmentId, target.consumerProjectId, target.hostEnvironment.id]);
}

export const databaseHostGrantTitle = (target: DatabaseHostAccessTarget) => 'hv-db-host-' + key(target);

export function databaseHostAccessState(target: DatabaseHostAccessTarget): EngineStateIdentity {
  return { provider: 'gcp', projectId: target.projectId, partition: 'project-shared', environmentId: 'database-host-access-' + key(target) };
}

function memberAccount(target: DatabaseHostAccessTarget, email: string) {
  const [account, domain] = email.split('@');
  if (email === gcpBootstrapServiceAccountEmail(target.consumerProjectId) || email === ciReleaseIdentity(target.consumerProjectId)) return false;
  return domain === target.consumerProjectId + '.iam.gserviceaccount.com' && email === account + '@' + domain
    && projectId.test(account) && (email === target.runtimeServiceAccountEmail || /^hv-[a-z0-9-]+-[0-9a-f]{8}$/.test(account));
}

function grantFor(target: DatabaseHostAccessTarget, email: string, role: typeof roles[number]): DatabaseHostGrant {
  const host = target.hostEnvironment;
  if (!memberAccount(target, email) || !projectId.test(host.gcpProjectId) || !projectId.test(target.consumerProjectId)
    || target.consumerProjectId === host.gcpProjectId || target.environmentId === host.id || !host.createdAt
    || host.region !== target.region || !/^[a-z][a-z0-9-]{0,96}[a-z0-9]$/.test(host.instanceName)) {
    throw new Error('The reviewed database host and consumer must be separate Google projects with verified workload identities in the same region.');
  }
  if (role === 'roles/cloudsql.instanceUser' && email !== target.runtimeServiceAccountEmail) throw new Error('Only the worker wake identity may use Cloud SQL IAM login.');
  // Google documents this exact resource type and name for Cloud SQL instance conditions.
  const name = 'projects/' + host.gcpProjectId + '/instances/' + host.instanceName;
  return { project: host.gcpProjectId, role, member: 'serviceAccount:' + email, condition: [{
    title: databaseHostGrantTitle(target), description: '',
    expression: 'resource.type == "sqladmin.googleapis.com/Instance" && resource.name == "' + name + '"',
  }] };
}
const addressOf = (grant: DatabaseHostGrant) => resourceType + '.connect_' + digest([grant.member, grant.role]);

export function desiredDatabaseHostGrants(target: DatabaseHostAccessTarget, remove: boolean): DatabaseHostGrants {
  if (remove) return {};
  const grants = [...new Set(target.clientAccounts)].map(email => grantFor(target, email, roles[0]));
  if (target.onDemand) grants.push(grantFor(target, target.runtimeServiceAccountEmail, roles[1]));
  return Object.fromEntries(grants.map(grant => [addressOf(grant), grant]));
}

/** Read only this consumer's exact conditional grants from the private state. Never adopt an existing grant by name. */
export function databaseHostGrantsInState(raw: unknown, target: DatabaseHostAccessTarget): DatabaseHostGrants {
  if (z.object({ format_version: z.string() }).strict().safeParse(raw).success) return {};
  const root = z.object({ values: z.object({ root_module: z.object({ child_modules: z.array(z.unknown()).max(0).optional(),
    resources: z.array(z.object({ address: z.string(), mode: z.literal('managed'), type: z.literal(resourceType),
      deposed: z.never().optional(), tainted: z.literal(false).optional(), values: grantSchema })).optional() }) }) }).parse(raw);
  const grants: DatabaseHostGrants = {};
  for (const row of root.values.root_module.resources ?? []) {
    const { role, member } = row.values;
    const exact = grantFor(target, member.replace(/^serviceAccount:/, ''), role);
    if (row.address !== addressOf(exact) || !isDeepStrictEqual(row.values, exact) || grants[row.address]) {
      throw new Error('The original database connection grant in private state differs from the selected host or application identity.');
    }
    grants[row.address] = exact;
  }
  return grants;
}

export function databaseHostAccessConfiguration(owned: DatabaseHostGrants, desired: DatabaseHostGrants): EngineConfiguration {
  const resources = Object.fromEntries(Object.entries({ ...owned, ...desired }).map(([address, grant]) =>
    [address, { actionId: 'database-host-grant:' + address, kind: 'project' as const, name: grant.member + ' ' + grant.role, requiresConfirm: true }]));
  const grants = Object.fromEntries(Object.entries(desired).map(([address, grant]) => [address.slice(resourceType.length + 1), grant]));
  const configuration = Object.keys(grants).length ? { resource: { [resourceType]: grants } } : {};
  return { resources, files: { 'database-host-access.tf.json': configuration } };
}

/** Review both the refreshed preview and the encrypted plan reopened at apply. Unknown identities and extra mutations block. */
export function reviewDatabaseHostGrantPlan(raw: unknown, owned: DatabaseHostGrants, desired: DatabaseHostGrants): boolean {
  const entry = z.object({ address: z.string(), mode: z.literal('managed'), type: z.literal(resourceType),
    provider_name: z.literal('registry.opentofu.org/hashicorp/google'), deposed: z.never().optional(), previous_address: z.never().optional(),
    change: z.object({ actions: z.array(z.string()).length(1), before: z.unknown(), after: z.unknown(), importing: z.never().optional(), after_unknown: z.unknown().optional() }) });
  const schema = z.object({ errored: z.literal(false).optional(), complete: z.literal(true).optional(),
    deferred_changes: z.array(z.unknown()).max(0).optional(), resource_drift: z.array(entry).optional(), resource_changes: z.array(entry) });
  const plan = schema.safeParse(raw);
  if (!plan.success) return false;
  // Another project IAM update can change the policy etag even while all our grants are identical.
  if (plan.data.resource_drift?.some(({ address, change }) => !owned[address] || change.actions[0] !== 'update' ||
    !isDeepStrictEqual(grantSchema.safeParse(change.before).data, owned[address]) || !isDeepStrictEqual(grantSchema.safeParse(change.after).data, owned[address]))) return false;
  const addresses = new Set([...Object.keys(owned), ...Object.keys(desired)]);
  return plan.data.resource_changes.every(({ address, change }) => {
    if (!addresses.delete(address)) return false;
    const from = owned[address], to = desired[address];
    const matches = (value: unknown, grant?: DatabaseHostGrant) => !grant ? value === null : isDeepStrictEqual(grantSchema.safeParse(value).data, grant);
    const unknown = change.after_unknown;
    if (unknown && (typeof unknown !== 'object' || Object.keys(unknown).some(k => k !== 'id' && k !== 'etag' && JSON.stringify((unknown as Record<string, unknown>)[k]).includes('true')))) return false;
    return change.actions[0] === (from && to ? 'no-op' : to ? 'create' : 'delete') && matches(change.before, from) && matches(change.after, to);
  }) && !addresses.size;
}
