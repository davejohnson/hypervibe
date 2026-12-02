import type { AlarmReading } from '../../../domain/services/alarm-report.js';

/** Read-only access to Cloud Monitoring, which is what reading alert policies and their open alerts needs. */
export const GCP_ALARM_READER_ROLE = 'roles/monitoring.viewer';

const API = 'https://monitoring.googleapis.com/v3';
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * The alert policies Google holds for one environment, with their current state. Policies are found by the
 * display-name prefix the engine gives them ("<project> / <environment> / "). A policy is firing while Google
 * holds an open alert for it; a policy with none is quiet.
 */
export async function readGcpAlarms(token: string, scope: { gcpProjectId: string; prefix: string }, fetchImpl: typeof fetch = fetch): Promise<AlarmReading[]> {
  const list = async (path: string, field: string): Promise<Array<Record<string, unknown>>> => {
    const items: Array<Record<string, unknown>> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const url = `${API}/projects/${scope.gcpProjectId}/${path}${path.includes('?') ? '&' : '?'}pageSize=500${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`Google alarm read failed (HTTP ${response.status}).`);
      const body = record(await response.json());
      for (const item of Array.isArray(body[field]) ? body[field] as unknown[] : []) items.push(record(item));
      if (typeof body.nextPageToken !== 'string' || !body.nextPageToken) return items;
      pageToken = body.nextPageToken;
    }
    throw new Error('Google alarm read did not finish.');
  };
  const policies = (await list('alertPolicies', 'alertPolicies')).filter(policy => typeof policy.name === 'string'
    && typeof policy.displayName === 'string' && policy.displayName.startsWith(scope.prefix) && policy.enabled === true);
  if (!policies.length) return [];
  const open = new Map<string, string | undefined>();
  for (const alert of await list(`alerts?filter=${encodeURIComponent('state="OPEN"')}`, 'alerts')) {
    const policy = record(alert.policy).name;
    if (alert.state !== 'OPEN' || typeof policy !== 'string') continue;
    const started = typeof alert.openTime === 'string' ? alert.openTime : undefined;
    if (!open.has(policy) || (started && (!open.get(policy) || started < open.get(policy)!))) open.set(policy, started);
  }
  return policies.map((policy): AlarmReading => {
    const name = (policy.displayName as string).slice(scope.prefix.length), about = record(policy.documentation).content;
    const since = open.get(policy.name as string);
    return { name, state: open.has(policy.name as string) ? 'firing' : 'ok', ...(since ? { since } : {}), ...(typeof about === 'string' ? { about } : {}) };
  });
}
