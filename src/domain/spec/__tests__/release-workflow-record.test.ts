import { expect, it } from 'vitest';
import { recordedReleaseWorkflows, releaseWorkflowRecord, wroteReleaseWorkflow } from '../release-workflow-record.js';

it('keeps earlier files when a newer one is written, and adds nothing for a file already recorded', () => {
  let bindings: Record<string, unknown> = { provider: 'aws' };
  for (const content of ['first', 'second']) bindings = { ...bindings, ...releaseWorkflowRecord(bindings, content) };
  expect(wroteReleaseWorkflow(bindings, 'first')).toBe(true);
  expect(wroteReleaseWorkflow(bindings, 'second')).toBe(true);
  expect(wroteReleaseWorkflow(bindings, 'second ')).toBe(false);
  expect(releaseWorkflowRecord(bindings, 'first')).toBeUndefined();
  expect(bindings.provider).toBe('aws');
});

it('ignores anything in the list that is not a fingerprint', () => {
  expect(recordedReleaseWorkflows({ releaseWorkflows: ['a'.repeat(64), 'not-a-hash', 7, null] })).toEqual(['a'.repeat(64)]);
  expect(recordedReleaseWorkflows({ releaseWorkflows: 'a'.repeat(64) })).toEqual([]);
  expect(recordedReleaseWorkflows({})).toEqual([]);
});

it('keeps the most recent fifty', () => {
  let bindings: Record<string, unknown> = {};
  for (let i = 0; i < 55; i++) bindings = { ...bindings, ...releaseWorkflowRecord(bindings, 'file ' + i) };
  expect(recordedReleaseWorkflows(bindings)).toHaveLength(50);
  expect(wroteReleaseWorkflow(bindings, 'file 54')).toBe(true);
  expect(wroteReleaseWorkflow(bindings, 'file 4')).toBe(false);
});
