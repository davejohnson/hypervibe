import { describe, expect, it } from 'vitest';
import { STAGED_PLAN_NOTE_PREFIX, stagedPlanNote } from '../staged-plan-note.js';
import type { PlanAction } from '../plan.types.js';

const action = (kind: PlanAction['resource']['kind'], name: string, type: PlanAction['type'] = 'create'): PlanAction =>
  ({ id: `${kind}:${name}`, type, resource: { kind, name, provider: 'railway' }, verified: true, reason: 'test' });

describe('the note on a plan that is only a first step', () => {
  it('names what this plan sets up, what the next one holds and the values that one needs', () => {
    const note = stagedPlanNote({
      environmentName: 'railway-staging',
      inThisPlan: [action('environment', 'railway-staging')],
      later: [action('database', 'postgres'), action('service', 'web'), action('storage', 'media'),
        action('secret', 'GOOGLE_CLIENT_ID', 'update'), action('secret', 'SG_SCRIPT_KEY', 'update'), action('service', 'idle', 'noop')],
      laterSecretInputs: ['SG_SCRIPT_KEY', 'GOOGLE_CLIENT_ID'],
    })!;
    expect(note.startsWith(STAGED_PLAN_NOTE_PREFIX)).toBe(true);
    expect(note).toContain('this plan only sets up the environment "railway-staging".');
    expect(note).toContain('A second plan then covers the database "postgres", the service "web", the bucket "media" and 2 secrets, for you to approve separately.');
    expect(note).toContain('It needs values for GOOGLE_CLIENT_ID and SG_SCRIPT_KEY; this one does not.');
    expect(note).not.toContain('idle');
  });

  it('names a resource once when several later actions belong to it', () => {
    const note = stagedPlanNote({ environmentName: 'staging', inThisPlan: [action('service', 'web')],
      later: [action('storage', 'media'), { ...action('storage', 'media'), id: 'storage:media:access' }, action('database', 'postgres')],
      laterSecretInputs: [] })!;
    expect(note).toContain('A second plan then covers the bucket "media" and the database "postgres", for you to approve separately.');
  });

  it('says nothing when no later work is known', () => {
    expect(stagedPlanNote({ environmentName: 'staging', inThisPlan: [action('service', 'web')],
      later: [action('service', 'web', 'noop')], laterSecretInputs: [] })).toBeUndefined();
  });
});
