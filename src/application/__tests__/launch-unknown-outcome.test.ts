import { expect, it } from 'vitest';
import { unknownEngineOutcome } from '../launch.js';

// Recorded on 2026-12-01: the connection dropped while Google Cloud was creating a database.
const lost = { actionId: 'database:postgres', status: 'pending', data: { engineSegment: 'opentofu:plan', outcomes: { 'google_sql_database.app': 'not_started', 'google_sql_database_instance.db': 'unknown' } } };

it('recognises a step the engine lost track of, which needs a fresh preview rather than the same plan', () => {
  expect(unknownEngineOutcome(lost)).toBe(true);
});

it('leaves ordinary waiting steps to continue with their plan', () => {
  expect(unknownEngineOutcome({ status: 'pending', data: { operation: 'certificate' } })).toBe(false);
  expect(unknownEngineOutcome({ status: 'pending' })).toBe(false);
  expect(unknownEngineOutcome({ ...lost, status: 'success' })).toBe(false);
  expect(unknownEngineOutcome({ status: 'pending', data: { outcomes: { 'google_sql_database.app': 'not_started' } } })).toBe(false);
});
