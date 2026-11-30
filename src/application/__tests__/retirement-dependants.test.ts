import { describe, expect, it } from 'vitest';
import { sourceDependants } from '../retirement-status.js';
import type { ProjectSpec } from '../../domain/spec/spec.schema.js';

const spec = (extra: Record<string, unknown>, project: Record<string, unknown> = {}) =>
  ({ ...project, environments: { old: {}, next: {}, staging: extra } }) as unknown as ProjectSpec;

describe('environments that still depend on a source being retired', () => {
  it.each([
    [{ deploy: { promoteFrom: 'old' } }, 'staging still uses old for releases or traffic.'],
    [{ domainTarget: { environment: 'old', service: 'web' } }, 'staging still uses old for releases or traffic.'],
    [{ dataMigration: { fromEnvironment: 'old' } }, 'staging still copies its data from old.'],
    [{ ios: { release: { promoteFrom: 'old' } } }, 'staging still promotes its iOS build from old.'],
  ])('names the dependant for %j', (settings, message) => {
    expect(sourceDependants(spec(settings), 'old')).toEqual([message]);
  });

  it.each(['github', 'devops', 'collaboration'])('names project-level %s settings planned through the source', (key) => {
    expect(sourceDependants(spec({}, { [key]: { canonicalEnvironment: 'old' } }), 'old'))
      .toEqual(['Project-level repository settings are still planned through old.']);
  });

  it('reports nothing when no other environment points at the source', () => {
    expect(sourceDependants(spec({ deploy: { promoteFrom: 'next' }, dataMigration: { fromEnvironment: 'next' } },
      { github: { canonicalEnvironment: 'next' } }), 'old')).toEqual([]);
  });

  it('ignores the source pointing at itself', () => {
    expect(sourceDependants({ environments: { old: { dataMigration: { fromEnvironment: 'old' } } } } as unknown as ProjectSpec, 'old')).toEqual([]);
  });
});
