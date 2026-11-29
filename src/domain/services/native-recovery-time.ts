import { z } from 'zod';

const providerTime = z.string().datetime({ offset: true });

/** Provider time in UTC, at the millisecond precision used for status comparisons. */
export function nativeRecoveryTime(value: unknown): string | undefined {
  const parsed = providerTime.safeParse(value);
  if (!parsed.success) return;
  const milliseconds = Date.parse(parsed.data);
  if (Number.isFinite(milliseconds) && milliseconds <= Date.now()) return new Date(milliseconds).toISOString();
}
