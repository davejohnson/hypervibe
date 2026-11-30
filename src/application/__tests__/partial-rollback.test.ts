import { expect, it } from 'vitest';
import { partialRollback } from '../engine-rollback.js';

const workloads = [{ name: 'web', image: 'r/web@sha256:a' }, { name: 'worker', image: 'r/worker@sha256:a' }, { name: 'nightly', image: 'r/nightly@sha256:a' }];

it('names the workloads a stopped rollback never reached', () => {
  const outcome = partialRollback(workloads, [
    { service: 'web', status: 'released', imageUri: 'r/web@sha256:a' },
    { service: 'worker', status: 'unknown' },
  ]);
  expect(outcome.workloads).toEqual({ restored: ['web'], unverified: ['worker'], notAttempted: ['nightly'] });
  expect(outcome.message).toContain('Restored to the earlier release: web.');
  expect(outcome.message).toContain('Outcome not verified: worker.');
  expect(outcome.message).toContain('Not attempted, still on the release they had before: nightly.');
  expect(outcome.message).toContain('two releases at once');
  expect(outcome.message).toContain('preview this rollback again');
});

it('does not count a workload that reports a different image as restored', () => {
  expect(partialRollback(workloads.slice(0, 1), [{ service: 'web', status: 'released', imageUri: 'r/web@sha256:b' }]).workloads)
    .toEqual({ restored: [], unverified: ['web'], notAttempted: [] });
});

it('adds nothing when the only workload failed', () => {
  expect(partialRollback(workloads.slice(0, 1), [{ service: 'web', status: 'failed' }]).message).toBeUndefined();
});

it('says nothing changed when the rollback stopped before the first workload', () => {
  const outcome = partialRollback(workloads, []);
  expect(outcome.workloads.notAttempted).toEqual(['web', 'worker', 'nightly']);
  expect(outcome.message).not.toContain('two releases');
});
