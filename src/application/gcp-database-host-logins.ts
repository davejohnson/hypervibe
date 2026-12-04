import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sqlAdmin } from '../adapters/providers/gcp/gcp-data.client.js';
import { iamDatabaseUser } from '../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import { engineSegmentOf, type EngineActionSegment, type EngineConfiguration, type EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { GcpDatabaseHost } from './gcp-database-location.js';
import type { SharedDatabaseEngine } from './shared-database/index.js';

/** The host's environment state never contains the consumer's SQL users. */
export interface HostLoginTarget { projectId: string; childId: string; host: GcpDatabaseHost; workerEmail?: string }
export const hostAdministrator = (childId: string) => 'hv_tenant_' + createHash('sha256').update(childId).digest('hex').slice(0, 24);
const operation = 'gcpDatabaseHostLogins';
export const hostLoginActionId = 'database-host:logins';
const scope = (target: HostLoginTarget): EngineStateIdentity => ({
  provider: 'gcp', projectId: target.projectId, environmentId: target.childId + '-host-logins', partition: 'project-shared',
});
const definitions = (target: HostLoginTarget) => [
  { key: 'administrator', name: hostAdministrator(target.childId), type: 'BUILT_IN' },
  ...(target.workerEmail ? [{ key: 'waker', name: iamDatabaseUser(target.workerEmail), type: 'CLOUD_IAM_SERVICE_ACCOUNT' }] : []),
];
export function hostLoginConfiguration(target: HostLoginTarget, remove: boolean): EngineConfiguration {
  const users = definitions(target);
  return {
    files: {
      'logins.tf.json': remove ? {} : {
        resource: {
          google_sql_user: Object.fromEntries(users.map(u => [u.key, {
            name: u.name, type: u.type, project: target.host.gcpProjectId, instance: target.host.instanceName,
            ...(u.key === 'administrator' && { password_wo: 'Hv4!${uuid()}', password_wo_version: 1 }),
          }]))
        }
      }
    }, resources: Object.fromEntries(users.map(u => ['google_sql_user.' + u.key,
    { actionId: hostLoginActionId, name: u.name, kind: 'environment' as const }]))
  };
}
interface Values { project?: string; instance?: string; name?: string; type?: string | null; id?: string; host?: string | null }
interface Change {
  address?: string; type?: string; mode?: string; deposed?: unknown; tainted?: boolean; change?: {
    actions?: string[]; importing?: unknown; before?: Values | null; after?: Values | null; after_unknown?: { type?: boolean };
  }
}
type ReviewedRow = { address: string; action: 'create' | 'delete' | 'no-op' };
export function reviewHostLoginPlan(shown: unknown, target: HostLoginTarget, remove: boolean, native: Map<string, string>): ReviewedRow[] | undefined {
  const document = shown as { format_version?: string; resource_changes?: Change[]; planned_values?: { root_module?: unknown }; errored?: boolean } | null;
  // OpenTofu omits resource_changes entirely once the last user has been removed.
  const verifiedEmpty = remove && document?.format_version === '1.2' && document.errored === false
    && isDeepStrictEqual(document.planned_values?.root_module, {});
  const changes = document?.resource_changes ?? (verifiedEmpty ? [] : undefined);
  if (!Array.isArray(changes)) return;
  const users = definitions(target);
  if (!remove && changes.length !== users.length) return;
  const out: ReviewedRow[] = [];
  for (const row of changes) {
    const user = users.find(u => 'google_sql_user.' + u.key === row.address);
    if (!user || !row.address || row.mode !== 'managed' || row.type !== 'google_sql_user' || row.tainted || row.deposed
      || row.change?.importing || row.change?.after_unknown?.type || row.change?.actions?.length !== 1 || out.some(r => r.address === row.address)) return;
    const before = row.change.before, after = row.change.after, action = row.change.actions[0];
    const matches = (v?: Values | null) => v?.project === target.host.gcpProjectId && v.instance === target.host.instanceName && v.name === user.name
      && (v.type === user.type || user.type === 'BUILT_IN' && (v.type === '' || v.type === null)) && !v.host;
    const owned = (v?: Values | null) => matches(v) && v!.id === user.name + '//' + target.host.instanceName;
    if (action === 'create' && !remove && before === null && matches(after) && !native.has(user.name)
      || action === 'no-op' && !remove && owned(before) && owned(after) && native.get(user.name) === user.type
      || action === 'delete' && remove && owned(before) && after === null && native.get(user.name) === user.type) out.push({ address: row.address, action });
    else return;
  }
  // A name present only on Google cannot be removed or taken over from another owner's state.
  if (remove && users.some(u => native.has(u.name) && !out.some(r => r.address === 'google_sql_user.' + u.key))) return;
  return out.sort((a, b) => a.address.localeCompare(b.address));
}
const problem = 'The setup or worker login on the selected host does not match its reviewed OpenTofu state. Hypervibe preserved the existing logins.';
async function nativeUsers(token: string, target: HostLoginTarget): Promise<Map<string, string> | undefined> {
  const response = await sqlAdmin(token, target.host.gcpProjectId, 'instances/' + target.host.instanceName + '/users');
  if (response.status !== 200) return;
  const list = await response.json().catch(() => null) as { kind?: unknown; items?: Values[]; nextPageToken?: unknown; warnings?: unknown } | null;
  if (list?.kind !== 'sql#usersList' || (list.nextPageToken !== undefined && list.nextPageToken !== '')
    || (list.warnings !== undefined && (!Array.isArray(list.warnings) || list.warnings.length))
    || (list.items !== undefined && !Array.isArray(list.items))) return;
  const users = new Map<string, string>();
  const expected = definitions(target);
  for (const user of list.items ?? []) {
    if (typeof user?.name !== 'string' || !user.name) return;
    const login = expected.find(u => u.name === user.name);
    if (!login) continue;
    // Cloud SQL omits the type for a built-in PostgreSQL user. IAM users have an explicit type.
    const type = user.type === undefined ? 'BUILT_IN' : user.type;
    if (user.project !== target.host.gcpProjectId || user.instance !== target.host.instanceName || users.has(user.name)
      || (user.host !== undefined && user.host !== '') || type !== login.type) return;
    users.set(user.name, type);
  }
  return users;
}
interface Review { target: HostLoginTarget; remove: boolean; rows: ReviewedRow[]; planId: string; segment: EngineActionSegment }
export async function planHostLogins(target: HostLoginTarget, token: string, engine: SharedDatabaseEngine, remove: boolean): Promise<PlanAction | { blocked: string } | undefined> {
  const native = await nativeUsers(token, target);
  if (!native) return { blocked: problem };
  const planId = randomUUID();
  let rows: ReviewedRow[] | undefined;
  const result = await engine.plan(hostLoginConfiguration(target, remove), scope(target), planId, shown => Boolean(rows = reviewHostLoginPlan(shown, target, remove, native)));
  if (!result.ok || !rows || result.blockers.length) return { blocked: !result.ok ? result.error : result.blockers.join(' ') || problem };
  const addresses = rows.filter(r => r.action !== 'no-op').map(r => r.address);
  if (!addresses.length) return;
  const mapped = result.actions.filter(action => action.type !== 'noop').flatMap(a => engineSegmentOf(a)?.addresses ?? []);
  if (!isDeepStrictEqual([...new Set(mapped)].sort(), addresses)) return { blocked: problem };
  const reviewed: Review = { target, remove, rows, planId, segment: { ...result.segment, addresses } };
  return {
    id: hostLoginActionId, type: remove ? 'destroy' : 'update', resource: { kind: 'environment', provider: 'gcp', name: target.host.name }, verified: true, requiresConfirm: true,
    reason: (remove ? 'Remove ' : 'Create ') + definitions(target).map(u => u.name).join(' and ') + ' for this tenant on ' + target.host.name + ' (' + target.host.instanceName + '). The owner application keeps its existing logins.',
    metadata: { operation, reviewed }
  };
}
export async function applyHostLogins(target: HostLoginTarget, token: string, engine: SharedDatabaseEngine, action: PlanAction, confirmed: readonly string[], remove: boolean) {
  const saved = action.metadata?.reviewed as Review | undefined;
  const blocked = { success: false, status: 'blocked' as const, message: problem };
  if (action.id !== hostLoginActionId || action.metadata?.operation !== operation || action.requiresConfirm !== true || !confirmed.includes(action.id) ||
    action.type !== (remove ? 'destroy' : 'update') || !saved || !isDeepStrictEqual(saved.target, target) || saved.remove !== remove ||
    !Array.isArray(saved.rows) || !isDeepStrictEqual(saved.rows.filter(r => r.action !== 'no-op').map(r => r.address), saved.segment?.addresses)) return blocked;
  const native = await nativeUsers(token, target);
  if (!native) return blocked;
  const result = await engine.apply(scope(target), saved.planId, saved.segment, shown => isDeepStrictEqual(reviewHostLoginPlan(shown, target, remove, native), saved.rows));
  const done = saved.segment.addresses.length > 0 && saved.segment.addresses.every(a => result.outcomes[a] === 'succeeded');
  return done ? { success: true, message: 'The reviewed tenant logins were ' + (remove ? 'removed.' : 'created. Run hv_plan to continue.') } : blocked;
}
