import { describe, expect, it } from 'vitest';
import { rateLimitObservationBlocker } from '../apply-plan.js';
import type { ObservedState } from '../../domain/ports/observe.port.js';

function makeObserved(partial: boolean, warnings: string[]): ObservedState {
  return {
    provider: 'railway',
    observedAt: '2026-12-10T19:51:17.238Z',
    projectExists: true,
    services: [],
    databases: [],
    caches: [],
    storage: [],
    partial,
    warnings,
  };
}

describe('rateLimitObservationBlocker (#1229)', () => {
  it('returns an actionable HTTP 429 blocker with rounded retry delay instead of misreporting drift', () => {
    const observed = makeObserved(true, [
      'Observation failed (railway): GraphQL Error (Code: 429): {"response":{"status":429,"headers":{},"body":"Rate limit exceeded, please try again in 91.94 seconds."}}',
    ]);

    const reason = rateLimitObservationBlocker(observed, 'railway');
    expect(reason).toContain('HTTP 429');
    expect(reason).toContain('92 seconds');
    expect(reason).toContain('railway');
  });

  it('ignores non-rate-limit warnings and complete observations', () => {
    expect(rateLimitObservationBlocker(makeObserved(false, ['Rate limit exceeded']), 'railway')).toBeUndefined();
    expect(rateLimitObservationBlocker(makeObserved(true, ['Observation failed (railway): timeout']), 'railway')).toBeUndefined();
    expect(rateLimitObservationBlocker(null, 'railway')).toBeUndefined();
  });
});
