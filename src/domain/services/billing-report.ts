import { z } from 'zod';

export interface ReportedSpend {
  state: 'reported';
  currency: string;
  monthToDate: number;
  through: string | 'unknown';
  projectedTotal: number | 'unknown';
  projectionBasis: string;
  biggestChange: { service: string; amount: number; comparison: string } | 'unknown';
}

export type BillingReport = ReportedSpend | { state: 'unknown'; reason: string; checkedAt?: string };
export const unknownSpend = (reason: string): BillingReport => ({ state: 'unknown', reason });

const reported = z.object({ state: z.literal('reported'), currency: z.string().regex(/^[A-Z]{3}$/), monthToDate: z.number(),
  through: z.iso.date(), projectedTotal: z.union([z.number(), z.literal('unknown')]), projectionBasis: z.string().max(300),
  biggestChange: z.union([z.literal('unknown'), z.object({ service: z.string().max(300), amount: z.number(), comparison: z.string().max(150) }).strict()]) }).strict();
export const billingReportSchema = z.union([reported, z.object({ state: z.literal('unknown'), reason: z.string().max(300), checkedAt: z.iso.datetime().optional() }).strict()]);

export interface DailyCharge { day: string; amount: number; service: string; currency: string }

/** All daily reports start at midnight UTC on the first day of the preceding month. */
export function billingComparisonStart(end: Date): string {
  return new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
}

export function summarizeCharges(rows: DailyCharge[], endExclusive: string, source: string): BillingReport {
  const currentMonth = endExclusive.slice(0, 7);
  const asOf = new Date(endExclusive);
  const daysInMonth = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth() + 1, 0)).getUTCDate();
  const from = billingComparisonStart(asOf);
  const currency = rows[0]?.currency;
  const cents = (value: number) => Math.round(value * 100) / 100;
  if (rows.some(row => !/^[A-Z]{3}$/.test(row.currency) || row.currency !== currency || !Number.isFinite(row.amount)
    || !row.service.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(row.day) || row.day < from || row.day >= endExclusive
    || !Number.isFinite(Date.parse(row.day)) || new Date(row.day).toISOString().slice(0, 10) !== row.day)) {
    return unknownSpend(source + ' did not return consistent daily charges in one currency.');
  }
  const current = rows.filter(row => row.day.startsWith(currentMonth));
  if (!currency || !current.length) return unknownSpend(source + ' has not reported tagged charges for this environment this month.');
  const through = current.reduce((last, row) => last > row.day ? last : row.day, '');
  const elapsed = Number(through.slice(-2));
  const monthToDate = current.reduce((sum, row) => sum + row.amount, 0);
  const previous = rows.filter(row => !row.day.startsWith(currentMonth));
  // Last month may be shorter than the day reached this month; compare with all of it then.
  const lastDayOfPrevious = new Date(Date.UTC(asOf.getUTCFullYear(), new Date(through).getUTCMonth(), 0)).getUTCDate();
  const cutoff = from.slice(0, 8) + String(Math.min(elapsed, lastDayOfPrevious)).padStart(2, '0');
  let biggestChange: 'unknown' | { service: string; amount: number; comparison: string } = 'unknown';
  if (previous.some(row => row.day >= cutoff)) {
    const deltas = new Map<string, number>();
    for (const row of current) deltas.set(row.service, (deltas.get(row.service) ?? 0) + row.amount);
    for (const row of previous.filter(row => row.day <= cutoff)) deltas.set(row.service, (deltas.get(row.service) ?? 0) - row.amount);
    const largest = [...deltas].sort(([a, x], [b, y]) => Math.abs(y) - Math.abs(x) || a.localeCompare(b))[0];
    if (largest && cents(largest[1]) !== 0) biggestChange = { service: largest[0], amount: cents(largest[1]), comparison: `Same days last month, through ${cutoff}` };
  }
  return { state: 'reported', monthToDate: cents(monthToDate), currency, through, biggestChange,
    projectedTotal: elapsed >= 3 ? cents(monthToDate / elapsed * daysInMonth) : 'unknown',
    projectionBasis: 'Linear estimate from the reported daily average after three calendar days. Usage can arrive late.' };
}
