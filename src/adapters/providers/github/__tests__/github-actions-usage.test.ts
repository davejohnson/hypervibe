import { describe, expect, it } from 'vitest';
import { readGitHubActionsUsage } from '../github-actions-usage.js';

const item = (date: string, repositoryName: string, quantity: number, grossAmount: number, netAmount: number, extra: Record<string, unknown> = {}) =>
  ({ date: `${date}T00:00:00Z`, product: 'actions', sku: 'Actions Linux', unitType: 'Minutes', quantity, pricePerUnit: 0.008, grossAmount, discountAmount: grossAmount - netAmount, netAmount, repositoryName, ...extra });

function github(owner: { login: string; type: string }, usage: Response | (() => Response)) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    if (String(url).includes('/settings/billing/usage')) return typeof usage === 'function' ? usage() : usage;
    return Response.json({ owner });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const read = (fetchImpl: typeof fetch, now = '2026-12-10T12:00:00Z') =>
  readGitHubActionsUsage({ token: 'secret-token', owner: 'dave', repo: 'shop', now: new Date(now), fetchImpl });

describe('GitHub Actions usage', () => {
  it('reports the account total, this repository\'s share and a whole-month estimate', async () => {
    const { calls, fetchImpl } = github({ login: 'dave', type: 'User' }, Response.json({ usageItems: [
      item('2026-12-01', 'shop', 100, 0.8, 0),
      item('2026-12-10', 'Shop', 250, 2, 1.2),
      item('2026-12-05', 'other', 500, 4, 4),
      item('2026-12-05', 'shop', 3, 0.75, 0.75, { sku: 'Actions storage', unitType: 'GigabyteHours' }),
      item('2026-12-05', 'shop', 9, 9, 9, { product: 'copilot' }),
      item('2026-11-30', 'shop', 9, 9, 9),
    ] }));
    expect(await read(fetchImpl)).toEqual({
      state: 'reported', account: 'dave', repository: 'dave/shop', currency: 'USD', through: '2026-12-10',
      accountTotals: { minutes: 850, usage: 7.55, billable: 5.95 },
      repositoryTotals: { minutes: 350, usage: 3.55, billable: 1.95 },
      projectedUsage: 23.41, projectedBillable: 18.45,
      projectionBasis: expect.stringContaining('Linear estimate'),
    });
    expect(calls[1]).toBe('https://api.github.com/users/dave/settings/billing/usage?year=2026&month=12');
  });

  it('reads an organization\'s report for a repository an organization owns', async () => {
    const { calls, fetchImpl } = github({ login: 'acme', type: 'Organization' }, Response.json({ usageItems: [] }));
    const report = await read(fetchImpl);
    expect(calls[1]).toBe('https://api.github.com/organizations/acme/settings/billing/usage?year=2026&month=12');
    expect(report).toMatchObject({ state: 'reported', account: 'acme', accountTotals: { minutes: 0, usage: 0, billable: 0 } });
  });

  it('gives no estimate before three days of the month have been reported', async () => {
    const { fetchImpl } = github({ login: 'dave', type: 'User' }, Response.json({ usageItems: [item('2026-12-02', 'shop', 10, 1, 1)] }));
    expect(await read(fetchImpl, '2026-12-02T08:00:00Z')).toMatchObject({ through: '2026-12-02', projectedUsage: 'unknown', projectedBillable: 'unknown' });
  });

  it('says which scope is missing when GitHub hides the report, instead of reporting zero', async () => {
    const { fetchImpl } = github({ login: 'dave', type: 'User' },
      () => new Response('{"message":"Not Found"}', { status: 404, headers: { 'x-accepted-oauth-scopes': 'user' } }));
    expect(await read(fetchImpl)).toEqual({ state: 'unknown',
      reason: 'GitHub did not let this connection read dave\'s billing usage. Its token needs the "user" scope.' });
  });

  it('is unknown, never zero, when the report is unreadable or the read fails', async () => {
    for (const usage of [Response.json({ nope: true }), Response.json({ usageItems: [item('2026-12-02', 'shop', 1, Number.NaN, 0)] }), new Response('', { status: 500 })]) {
      expect((await read(github({ login: 'dave', type: 'User' }, usage).fetchImpl)).state).toBe('unknown');
    }
    const failing = (async () => { throw new Error('secret-token leaked?'); }) as unknown as typeof fetch;
    const report = await read(failing);
    expect(report.state).toBe('unknown');
    expect(JSON.stringify(report)).not.toContain('secret-token');
  });
});
