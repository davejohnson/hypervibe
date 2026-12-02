import { ARM, AZURE_SCOPES, azureRest, type AzureTokenProvider } from './azure-ops.client.js';
import type { AlarmReading } from '../../../domain/services/alarm-report.js';

type Rule = { id: string; name: string; description?: string; kind: 'metric' | 'query'; shared: boolean; createdAt?: string };
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * The alarms Azure holds for one environment, with their current state. Rules are found by the owner tag the engine
 * puts on them, so another environment's rules in the same resource group are never read as this one's.
 * A metric alarm reports its own state. A log alarm has no state of its own: it is firing while Azure holds an
 * alert it raised that has not resolved (shapes observed live on 2026-12-01).
 * With `sharedLabel`, the project's shared alarms (the shared database server's storage) are returned as well, apart
 * from the environment's own: they carry the shared tag and no environment tag.
 */
export async function readAzureAlarms(tokens: AzureTokenProvider, scope: { subscriptionId: string; resourceGroup: string; environmentId: string; sharedLabel?: string }): Promise<{ own: AlarmReading[]; shared: AlarmReading[] }> {
  const group = `/subscriptions/${scope.subscriptionId}/resourceGroups/${scope.resourceGroup}`;
  const get = async (path: string) => {
    const response = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', ARM + path);
    if (response.status !== 200) throw new Error(`Azure alarm read failed (HTTP ${response.status}).`);
    return response.body;
  };
  const list = async (path: string, kind: Rule['kind']): Promise<Rule[]> => {
    const rules: Rule[] = [];
    for (let next: string | undefined = path, pages = 0; next && pages < 20; pages++) {
      const body: Record<string, unknown> = await get(next);
      for (const item of Array.isArray(body.value) ? body.value : []) {
        const rule = record(item), tags = record(rule.tags), properties = record(rule.properties);
        if (typeof rule.id !== 'string' || typeof rule.name !== 'string' || !rule.id.toLowerCase().startsWith(group.toLowerCase() + '/')) continue;
        if (tags['managed-by'] !== 'hypervibe' || properties.enabled !== true) continue;
        const own = String(tags['hv-environment']).toLowerCase() === scope.environmentId.toLowerCase();
        const shared = !own && scope.sharedLabel !== undefined && tags['hv-environment'] === undefined && tags['hv-shared'] === scope.sharedLabel;
        if (!own && !shared) continue;
        const createdAt = record(rule.systemData).createdAt;
        rules.push({ id: rule.id, name: rule.name, kind, shared, ...(typeof createdAt === 'string' ? { createdAt } : {}), ...(typeof properties.description === 'string' ? { description: properties.description } : {}) });
      }
      next = typeof body.nextLink === 'string' && body.nextLink.startsWith(ARM + '/') ? body.nextLink.slice(ARM.length) : undefined;
    }
    return rules;
  };
  const rules = [
    ...await list(`${group}/providers/Microsoft.Insights/metricAlerts?api-version=2018-03-01`, 'metric'),
    ...await list(`${group}/providers/Microsoft.Insights/scheduledQueryRules?api-version=2023-03-15-preview`, 'query'),
  ];
  const raised = rules.some(rule => rule.kind === 'query')
    ? await get(`${group}/providers/Microsoft.AlertsManagement/alerts?api-version=2019-05-05-preview&timeRange=7d&monitorCondition=Fired`) : {};
  const open = new Map<string, string | undefined>();
  const created = new Map(rules.flatMap(rule => rule.createdAt ? [[rule.id.toLowerCase(), rule.createdAt] as const] : []));
  for (const item of Array.isArray(raised.value) ? raised.value : []) {
    const essentials = record(record(record(item).properties).essentials);
    if (essentials.monitorCondition !== 'Fired' || typeof essentials.alertRule !== 'string') continue;
    const key = essentials.alertRule.toLowerCase(), started = typeof essentials.startDateTime === 'string' ? essentials.startDateTime : undefined;
    // Seen live on 2026-12-02: a rule deleted with its environment leaves its unresolved alert behind for days, and a new
    // rule of the same name has the same ID. An alert raised before the rule was created is not this rule's.
    const born = created.get(key);
    if (born && started && Date.parse(started) < Date.parse(born)) continue;
    if (!open.has(key) || (started && (!open.get(key) || started < open.get(key)!))) open.set(key, started);
  }
  const readings = await Promise.all(rules.map(async (rule): Promise<AlarmReading> => {
    const about = rule.description ? { about: rule.description } : {};
    if (rule.kind === 'query') {
      const since = open.get(rule.id.toLowerCase());
      return open.has(rule.id.toLowerCase()) ? { name: rule.name, state: 'firing', ...(since ? { since } : {}), ...about } : { name: rule.name, state: 'ok', ...about };
    }
    const body = await get(`${rule.id}/status?api-version=2018-03-01`);
    const statuses = (Array.isArray(body.value) ? body.value : []).map(item => record(record(item).properties));
    const unhealthy = statuses.filter(status => status.status === 'Unhealthy');
    const since = unhealthy.map(status => status.timestamp).filter((time): time is string => typeof time === 'string').sort()[0];
    const state = unhealthy.length ? 'firing' : statuses.length && statuses.every(status => status.status === 'Healthy') ? 'ok' : 'no-data';
    return { name: rule.name, state, ...(since ? { since } : {}), ...about };
  }));
  return { own: readings.filter((_, index) => !rules[index]!.shared), shared: readings.filter((_, index) => rules[index]!.shared) };
}
