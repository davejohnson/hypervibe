import { RejectedGitHubToken } from './github-api-fetch.js';
/**
 * This month's GitHub Actions usage for the account that owns a repository.
 *
 * GitHub reports usage per account (the included allowance and any budget belong to the account, not a repository),
 * so the report carries the account total and this repository's share. GitHub offers no way to read a personal
 * account's budget or the included minutes left, so neither is reported.
 * Endpoints: https://docs.github.com/en/rest/billing/usage
 */
export interface ActionsUsageTotals { minutes: number; usage: number; billable: number }

export interface ReportedActionsUsage {
  state: 'reported';
  account: string;
  repository: string;
  currency: 'USD';
  /** Last day GitHub has reported, YYYY-MM-DD. */
  through: string;
  accountTotals: ActionsUsageTotals;
  repositoryTotals: ActionsUsageTotals;
  /** Whole-month estimates for the account. */
  projectedUsage: number | 'unknown';
  projectedBillable: number | 'unknown';
  projectionBasis: string;
}

export type ActionsUsageReport = ReportedActionsUsage | { state: 'unknown'; reason: string };

interface UsageItem { date?: unknown; product?: unknown; unitType?: unknown; quantity?: unknown; grossAmount?: unknown; netAmount?: unknown; repositoryName?: unknown }

const unknown = (reason: string): ActionsUsageReport => ({ state: 'unknown', reason });
const cents = (value: number) => Math.round(value * 100) / 100;
export const ACTIONS_USAGE_PROJECTION_BASIS = 'Linear estimate from the daily average so far, after three calendar days. Usage can arrive late.';

export async function readGitHubActionsUsage(input: {
  token: string; owner: string; repo: string; now?: Date; fetchImpl?: typeof fetch; signal?: AbortSignal;
}): Promise<ActionsUsageReport> {
  const { token, owner, repo } = input;
  const now = input.now ?? new Date();
  const fetchImpl = input.fetchImpl ?? fetch;
  const signal = input.signal ?? AbortSignal.timeout(8_000);
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const get = (path: string) => fetchImpl(`https://api.github.com${path}`, { headers, signal });
  try {
    const repository = await get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    if (!repository.ok) return unknown('GitHub did not return this repository, so its account\'s usage was not read.');
    const described = await repository.json() as { owner?: { login?: unknown; type?: unknown } };
    const account = described.owner?.login;
    if (typeof account !== 'string' || !account) return unknown('GitHub did not say which account owns this repository.');
    const organization = described.owner?.type === 'Organization';
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;
    const base = organization ? `/organizations/${encodeURIComponent(account)}` : `/users/${encodeURIComponent(account)}`;
    const response = await get(`${base}/settings/billing/usage?year=${year}&month=${month}`);
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      // GitHub answers 404 when a token lacks access, and names what a classic token needs in this header
      // (observed live on 2026-12-01: "user" for a personal account).
      const scope = response.headers.get('x-accepted-oauth-scopes')?.split(',')[0]?.trim();
      const needs = scope && /^[a-z:_]{1,40}$/.test(scope) ? `Its token needs the "${scope}" scope.`
        : organization ? 'Its token needs read access to the organization\'s administration settings.' : 'Its token needs read access to the account\'s plan.';
      return unknown(`GitHub did not let this connection read ${account}'s billing usage. ${needs}`);
    }
    if (!response.ok) return unknown('GitHub could not report billing usage just now.');
    const body = await response.json() as { usageItems?: unknown };
    if (!Array.isArray(body.usageItems)) return unknown('GitHub returned a billing report Hypervibe could not read.');
    const prefix = `${year}-${String(month).padStart(2, '0')}`;
    const accountTotals: ActionsUsageTotals = { minutes: 0, usage: 0, billable: 0 };
    const repositoryTotals: ActionsUsageTotals = { minutes: 0, usage: 0, billable: 0 };
    let through = '';
    for (const item of body.usageItems as UsageItem[]) {
      if (typeof item.product !== 'string' || item.product.toLowerCase() !== 'actions') continue;
      if (typeof item.date !== 'string' || !item.date.startsWith(prefix)) continue;
      const usage = item.grossAmount;
      const billable = item.netAmount;
      // A missing amount is not zero.
      if (typeof usage !== 'number' || typeof billable !== 'number' || !Number.isFinite(usage) || !Number.isFinite(billable)) return unknown('GitHub returned a billing report Hypervibe could not read.');
      // Storage is billed in gigabyte-hours; only runner time counts as minutes.
      const minutes = typeof item.unitType === 'string' && item.unitType.toLowerCase() === 'minutes' && typeof item.quantity === 'number' && Number.isFinite(item.quantity) ? item.quantity : 0;
      const day = item.date.slice(0, 10);
      if (day > through) through = day;
      const mine = typeof item.repositoryName === 'string' && item.repositoryName.toLowerCase() === repo.toLowerCase();
      for (const totals of mine ? [accountTotals, repositoryTotals] : [accountTotals]) {
        totals.minutes += minutes; totals.usage += usage; totals.billable += billable;
      }
    }
    if (!through) through = `${prefix}-${String(now.getUTCDate()).padStart(2, '0')}`;
    const elapsed = Number(through.slice(-2));
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const project = (value: number) => elapsed >= 3 ? cents(value / elapsed * daysInMonth) : 'unknown' as const;
    const round = (totals: ActionsUsageTotals): ActionsUsageTotals => ({ minutes: Math.round(totals.minutes), usage: cents(totals.usage), billable: cents(totals.billable) });
    return { state: 'reported', account, repository: `${owner}/${repo}`, currency: 'USD', through,
      accountTotals: round(accountTotals), repositoryTotals: round(repositoryTotals),
      projectedUsage: project(accountTotals.usage), projectedBillable: project(accountTotals.billable), projectionBasis: ACTIONS_USAGE_PROJECTION_BASIS };
  } catch (error) {
    if (error instanceof RejectedGitHubToken) return unknown(error.message);
    return unknown('GitHub billing usage could not be read. Check the GitHub connection and try again.');
  }
}
