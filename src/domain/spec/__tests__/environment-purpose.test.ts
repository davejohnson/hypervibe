import { describe, expect, it } from 'vitest';
import { primaryEnvironment, recordEnvironmentPurpose } from '../environment-purpose.js';

describe('selecting the main site', () => {
  it('keeps two unmarked sites ambiguous even when one has its own hostname', () => {
    const spec = { environments: { demo: { production: undefined, domain: 'preview.example.org' }, shop: {} } };
    expect(primaryEnvironment(spec)).toBeUndefined();
    recordEnvironmentPurpose(spec);
    expect(spec).not.toHaveProperty('primaryEnvironment');
  });

  it('does not select a destination because a traffic switch was proposed in Git', () => {
    const spec = { environments: { old: { production: undefined, domain: 'shop.example.org', domainTarget: { environment: 'new' } }, new: {} } };
    expect(primaryEnvironment(spec)).toBeUndefined();
  });

  it('uses the explicitly live site when adding it to a legacy project', () => {
    const previous = { environments: { demo: {} } };
    const spec = { environments: { ...previous.environments, shop: { production: true } } };
    recordEnvironmentPurpose(spec, previous);
    expect(spec).toHaveProperty('primaryEnvironment', 'shop');
    expect(spec.environments.demo).not.toHaveProperty('production');
  });
});
