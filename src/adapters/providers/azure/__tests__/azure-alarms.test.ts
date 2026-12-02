import { expect, it } from 'vitest';
import { readAzureAlarms } from '../azure-alarms.js';

// Response shapes observed on a real subscription on 2026-12-01.
const subscriptionId = '11111111-2222-3333-4444-555555555555', resourceGroup = 'hv-app', environmentId = '8193f7f7-48b4-4e0f-81f1-84593b1aded3';
const group = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}`;
const tags = { 'managed-by': 'hypervibe', 'hv-environment': environmentId };
const metric = (name: string, extra: Record<string, unknown> = {}) => ({ id: `${group}/providers/Microsoft.Insights/metricAlerts/${name}`, name, tags, properties: { enabled: true, description: 'About ' + name }, ...extra });
const queryRule = { id: `${group}/providers/Microsoft.Insights/scheduledQueryRules/hv-app-live-application-errors`, name: 'hv-app-live-application-errors', tags, properties: { enabled: true } };

function tokens(routes: Record<string, unknown>, calls: string[] = []) {
  return { calls, get: async () => 'token', fetchImpl: (async (url: string) => {
    const path = url.replace('https://management.azure.com', '').split('?')[0]!;
    calls.push(path);
    const body = routes[path];
    return { status: body === undefined ? 500 : 200, ok: body !== undefined, json: async () => body ?? {}, text: async () => JSON.stringify(body ?? {}) };
  }) as never };
}
const status = (...values: string[]) => ({ value: values.map(value => ({ properties: { dimensions: {}, status: value, timestamp: '2026-12-01T18:43:34.6942509Z' } })) });

it('reads each of the environment\'s alarms and says which are firing', async () => {
  const routes = {
    [`${group}/providers/Microsoft.Insights/metricAlerts`]: { value: [metric('hv-app-live-web-request-timeouts'), metric('hv-app-live-worker-restarts'), metric('hv-app-live-ticker-restarts'),
      metric('hv-app-other-web-request-timeouts', { tags: { ...tags, 'hv-environment': 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' } }), metric('by-hand', { tags: {} }),
      metric('hv-app-live-off', { properties: { enabled: false } })] },
    [`${group}/providers/Microsoft.Insights/scheduledQueryRules`]: { value: [queryRule] },
    [`${group}/providers/Microsoft.Insights/metricAlerts/hv-app-live-web-request-timeouts/status`]: status('Healthy', 'Healthy'),
    [`${group}/providers/Microsoft.Insights/metricAlerts/hv-app-live-worker-restarts/status`]: status('Healthy', 'Unhealthy'),
    [`${group}/providers/Microsoft.Insights/metricAlerts/hv-app-live-ticker-restarts/status`]: status('Unknown'),
    [`${group}/providers/Microsoft.AlertsManagement/alerts`]: { value: [
      { properties: { essentials: { alertRule: queryRule.id.toUpperCase(), monitorCondition: 'Fired', startDateTime: '2026-12-01T19:00:00Z' } } },
      { properties: { essentials: { alertRule: queryRule.id, monitorCondition: 'Fired', startDateTime: '2026-12-01T18:50:00Z' } } },
      { properties: { essentials: { alertRule: `${group}/providers/Microsoft.Insights/scheduledQueryRules/another`, monitorCondition: 'Fired' } } }] },
  };
  const calls: string[] = [];
  const read = (await readAzureAlarms(tokens(routes, calls), { subscriptionId, resourceGroup, environmentId })).own;
  expect(read).toEqual([
    { name: 'hv-app-live-web-request-timeouts', state: 'ok', about: 'About hv-app-live-web-request-timeouts' },
    { name: 'hv-app-live-worker-restarts', state: 'firing', since: '2026-12-01T18:43:34.6942509Z', about: 'About hv-app-live-worker-restarts' },
    { name: 'hv-app-live-ticker-restarts', state: 'no-data', about: 'About hv-app-live-ticker-restarts' },
    { name: 'hv-app-live-application-errors', state: 'firing', since: '2026-12-01T18:50:00Z' },
  ]);
  // Another environment's alarm, one made by hand and a disabled one are never read.
  expect(calls.filter(path => path.endsWith('/status'))).toHaveLength(3);
});

it('reports a log alarm as quiet only when Azure holds no unresolved alert for it', async () => {
  const read = await readAzureAlarms(tokens({ [`${group}/providers/Microsoft.Insights/metricAlerts`]: { value: [] }, [`${group}/providers/Microsoft.Insights/scheduledQueryRules`]: { value: [queryRule] },
    [`${group}/providers/Microsoft.AlertsManagement/alerts`]: { value: [{ properties: { essentials: { alertRule: queryRule.id, monitorCondition: 'Resolved' } } }] } }), { subscriptionId, resourceGroup, environmentId });
  expect(read).toEqual({ own: [{ name: 'hv-app-live-application-errors', state: 'ok' }], shared: [] });
});

it('fails the read, and never reports quiet, when Azure does not answer', async () => {
  await expect(readAzureAlarms(tokens({ [`${group}/providers/Microsoft.Insights/metricAlerts`]: { value: [metric('hv-app-live-web-request-timeouts')] },
    [`${group}/providers/Microsoft.Insights/scheduledQueryRules`]: { value: [] } }), { subscriptionId, resourceGroup, environmentId })).rejects.toThrow('Azure alarm read failed');
});

// Seen live on 2026-12-01: the storage alarm of the project's shared database server carries the shared tag and no
// environment tag, so hv_status left it out for every environment that depends on that server.
it('reads the shared database server\'s alarm only when asked for the project\'s shared label', async () => {
  const shared = metric('hv-app-shared-postgres-storage', { tags: { 'managed-by': 'hypervibe', 'hv-shared': 'testing' } });
  const routes = {
    [`${group}/providers/Microsoft.Insights/metricAlerts`]: { value: [metric('hv-app-live-web-request-timeouts'), shared, metric('other-project', { tags: { 'managed-by': 'hypervibe', 'hv-shared': 'other' } })] },
    [`${group}/providers/Microsoft.Insights/scheduledQueryRules`]: { value: [] },
    [`${group}/providers/Microsoft.Insights/metricAlerts/hv-app-live-web-request-timeouts/status`]: status('Healthy'),
    [`${group}/providers/Microsoft.Insights/metricAlerts/hv-app-shared-postgres-storage/status`]: status('Unhealthy'),
  };
  expect(await readAzureAlarms(tokens(routes), { subscriptionId, resourceGroup, environmentId, sharedLabel: 'testing' })).toEqual({
    own: [{ name: 'hv-app-live-web-request-timeouts', state: 'ok', about: 'About hv-app-live-web-request-timeouts' }],
    shared: [{ name: 'hv-app-shared-postgres-storage', state: 'firing', since: '2026-12-01T18:43:34.6942509Z', about: 'About hv-app-shared-postgres-storage' }],
  });
  expect((await readAzureAlarms(tokens(routes), { subscriptionId, resourceGroup, environmentId })).shared).toEqual([]);
});

// Seen live on 2026-12-02: an environment torn down the day before left an unresolved alert behind. Launched again,
// its error alarm has the same ID and was reported as firing since before it existed.
it('does not count an alert raised before the rule was created', async () => {
  const reborn = { ...queryRule, systemData: { createdAt: '2026-12-02T05:50:00Z' } };
  const routes = (startDateTime: string) => ({ [`${group}/providers/Microsoft.Insights/metricAlerts`]: { value: [] }, [`${group}/providers/Microsoft.Insights/scheduledQueryRules`]: { value: [reborn] },
    [`${group}/providers/Microsoft.AlertsManagement/alerts`]: { value: [{ properties: { essentials: { alertRule: queryRule.id, monitorCondition: 'Fired', startDateTime } } }] } });
  expect((await readAzureAlarms(tokens(routes('2026-12-01T18:49:18.265431Z')), { subscriptionId, resourceGroup, environmentId })).own).toEqual([{ name: queryRule.name, state: 'ok' }]);
  expect((await readAzureAlarms(tokens(routes('2026-12-02T06:10:00Z')), { subscriptionId, resourceGroup, environmentId })).own).toEqual([{ name: queryRule.name, state: 'firing', since: '2026-12-02T06:10:00Z' }]);
});
