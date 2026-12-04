import { azureDeployToken, type AzureDeployAccess } from './azure-engine.adapter.js';
import { billingComparisonStart, unknownSpend, summarizeCharges, type DailyCharge, type BillingReport } from '../../../domain/services/billing-report.js';

const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const unreadable = () => unknownSpend('Azure did not return a complete, single-currency report for the environment tag.');

/** Azure Cost Management Query groups actual pre-tax charges by usage day and service. */
export async function azureEnvironmentSpend(access: AzureDeployAccess, environmentId: string, now = new Date(),
  fetchImpl: typeof fetch = fetch, signal?: AbortSignal, onCredentialRejected?: () => boolean): Promise<BillingReport> {
  const today = isoDay(now);
  if (today.endsWith('-01')) return unknownSpend('There are no completed usage days in this month yet.');
  const year = now.getUTCFullYear(), month = now.getUTCMonth();
  const from = billingComparisonStart(now);
  const yesterday = isoDay(new Date(Date.UTC(year, month, now.getUTCDate() - 1)));
  const scope = `/subscriptions/${access.subscriptionId}/resourceGroups/${access.resourceGroup}`;
  const endpoint = 'https://management.azure.com' + scope + '/providers/Microsoft.CostManagement/query?api-version=2025-03-01';
  const token = await azureDeployToken(access, fetchImpl, signal, onCredentialRejected);
  const request = { method: 'POST', redirect: 'error' as const,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'ActualCost', timeframe: 'Custom', timePeriod: { from: from + 'T00:00:00Z', to: yesterday + 'T23:59:59Z' },
      dataset: { granularity: 'Daily', aggregation: { amount: { name: 'PreTaxCost', function: 'Sum' } },
        grouping: [{ type: 'Dimension', name: 'ServiceName' }], filter: { tags: { name: 'hv-environment', operator: 'In', values: [environmentId.toLowerCase()] } } } }) };
  const rows: DailyCharge[] = [];
  const seen = new Set<string>();
  let page = endpoint;
  for (let count = 0; count < 10; count++) {
    const response = await fetchImpl(page, { ...request, signal: signal ?? AbortSignal.timeout(15_000) });
    if (response.status === 403) return unknownSpend('The Azure connection cannot read cost data for the project resource group.');
    if (response.status !== 200) return unreadable();
    const body = await response.json() as { properties?: { columns?: { name?: string }[]; rows?: unknown[][]; nextLink?: string | null } };
    const report = body.properties;
    if (!report || !Array.isArray(report.rows) || !Array.isArray(report.columns)) return unreadable();
    const fields = report.columns.map(column => column.name);
    const [cost, date, service, unit] = ['PreTaxCost', 'UsageDate', 'ServiceName', 'Currency'].map(name => fields.indexOf(name)) as [number, number, number, number];
    if (Math.min(cost, date, service, unit) < 0 || new Set(fields).size !== fields.length) return unreadable();
    for (const row of report.rows) {
      if (!Array.isArray(row)) return unreadable();
      const amount = row[cost], name = row[service], code = row[unit];
      const day = String(row[date]).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
      if (typeof amount !== 'number' || typeof name !== 'string' || typeof code !== 'string') return unreadable();
      rows.push({ day, amount, service: name, currency: code });
    }
    if (!report.nextLink) return summarizeCharges(rows, today, 'Azure');
    // Azure supplies the continuation token. Keep the credential on the original account, API and host.
    const next = new URL(report.nextLink, endpoint);
    const original = new URL(endpoint);
    const token = next.searchParams.get('$skiptoken');
    if (next.origin !== original.origin || next.pathname.toLowerCase() !== original.pathname.toLowerCase()
      || !token || seen.has(token)) return unreadable();
    seen.add(token);
    original.searchParams.set('$skiptoken', token);
    page = original.toString();
  }
  return unreadable();
}
