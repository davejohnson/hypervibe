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
  it('returns an actionable HTTP 429 blocker with rounded retry delay and consistent hv_plan recovery', () => {
    const observed = makeObserved(true, [
      'Observation failed (railway): GraphQL Error (Code: 429): {"response":{"status":429,"headers":{},"body":"Rate limit exceeded, please try again in 91.94 seconds."}}',
    ]);

    const blocker = rateLimitObservationBlocker(observed, 'railway');
    expect(blocker).toEqual({
      provider: 'railway',
      reason: 'Provider railway API rate limit exceeded (HTTP 429). Wait about 92 seconds, then re-run hv_plan and hv_apply. Live infrastructure was not modified.',
    });
  });

  it('attributes rate limits to the originating provider named in the warning rather than the hosting provider', () => {
    const observed = makeObserved(true, [
      'Observation failed (gcs): HTTP 429 Too Many Requests',
    ]);

    expect(rateLimitObservationBlocker(observed, 'railway')).toMatchObject({
      provider: 'gcs',
      reason: expect.stringContaining('Provider gcs API rate limit exceeded (HTTP 429)'),
    });
  });

  it('does not misclassify a service named api-429 or non-rate-limit warnings as HTTP 429', () => {
    expect(rateLimitObservationBlocker(
      makeObserved(true, ['Observation failed (railway): permission denied for service api-429']),
      'railway'
    )).toBeUndefined();
    expect(rateLimitObservationBlocker(makeObserved(false, ['Rate limit exceeded']), 'railway')).toBeUndefined();
    expect(rateLimitObservationBlocker(makeObserved(true, ['Observation failed (railway): timeout']), 'railway')).toBeUndefined();
    expect(rateLimitObservationBlocker(null, 'railway')).toBeUndefined();
  });
});
