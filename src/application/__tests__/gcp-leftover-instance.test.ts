import { expect, it } from 'vitest';
import { leftoverInstanceBlocker } from '../infrastructure-engine.js';

const ours = { settings: { userLabels: { 'managed-by': 'hypervibe' } } };

it('waits for a database Google is still creating instead of adopting it halfway', () => {
  // Shape returned by Cloud SQL on 2026-12-01 while the instance was being created.
  const blocked = leftoverInstanceBlocker('hv-hv935-db-4144cd', { ...ours, state: 'PENDING_CREATE', createTime: '2026-12-01T20:03:29.372Z' });
  expect(blocked).toContain('still creating the database hv-hv935-db-4144cd (started 2026-12-01T20:03:29.372Z)');
  expect(blocked).toContain('run this again when it is ready');
});

it('adopts a running instance of its own and refuses one that is not', () => {
  expect(leftoverInstanceBlocker('db', { ...ours, state: 'RUNNABLE' })).toBeUndefined();
  expect(leftoverInstanceBlocker('db', { state: 'RUNNABLE', settings: { userLabels: {} } })).toBe('A Cloud SQL instance named db exists but is not managed by Hypervibe.');
  expect(leftoverInstanceBlocker('db', { state: 'PENDING_CREATE' })).toContain('not managed by Hypervibe');
});
