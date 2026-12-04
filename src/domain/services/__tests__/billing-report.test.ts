import { describe, expect, it } from 'vitest';
import { summarizeCharges, type DailyCharge } from '../billing-report.js';

function days(month: string, count: number, amount: number, service = 'compute'): DailyCharge[] {
  return Array.from({ length: count }, (_, index) => ({ day: `${month}-${String(index + 1).padStart(2, '0')}`, amount, service, currency: 'USD' }));
}

describe('month-over-month comparison', () => {
  it.each([
    ['the 30th after February', '2026-02', 28, '2026-03', 30, '2026-03-31', '2026-02-28'],
    ['the 30th after a leap-year February', '2028-02', 29, '2028-03', 30, '2028-03-31', '2028-02-29'],
    ['the 29th after February', '2026-02', 28, '2026-03', 29, '2026-03-30', '2026-02-28'],
  ])('still compares with last month on %s', (_name, last, lastDays, current, currentDays, endExclusive, through) => {
    const report = summarizeCharges([...days(last, lastDays, 1), ...days(current, currentDays, 3)], endExclusive, 'Test');
    expect(report).toMatchObject({ state: 'reported', biggestChange: { service: 'compute', amount: currentDays * 3 - lastDays,
      comparison: `Same days last month, through ${through}` } });
  });

  it('keeps the same-day comparison in the middle of a month', () => {
    const report = summarizeCharges([...days('2026-02', 28, 1), ...days('2026-03', 10, 3)], '2026-03-11', 'Test');
    expect(report).toMatchObject({ biggestChange: { amount: 20, comparison: 'Same days last month, through 2026-02-10' } });
  });

  it('stays unknown when last month is not reported through the matching day', () => {
    const report = summarizeCharges([...days('2026-02', 5, 1), ...days('2026-03', 30, 3)], '2026-03-31', 'Test');
    expect(report).toMatchObject({ state: 'reported', biggestChange: 'unknown' });
  });
});
