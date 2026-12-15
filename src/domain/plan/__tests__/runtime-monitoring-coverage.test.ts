import { expect, it } from 'vitest';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import { runtimeMonitoringCoverage } from '../runtime-monitoring-coverage.js';
import { incidentEmailSuggestions } from '../../spec/runtime-observation.js';
import type { PlanAction } from '../plan.types.js';

it('offers an older app monitoring without overriding an explicit choice or reaching another cloud', () => {
  const base = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: 'shop', environments: {
    legacy: base, paused: { ...base, alarms: false }, quiet: { ...base, alarms: true, alarmEmail: false },
    prod: { ...base, alarms: true, alarmEmail: 'ops@example.org' },
    other: { ...base, hosting: { provider: 'aws' }, alarms: true },
  } });
  const before = structuredClone(spec);
  expect(incidentEmailSuggestions(spec)).toEqual([expect.stringMatching(/shop.*legacy.*incident email.*charge.*keep current settings/i)]);
  expect(incidentEmailSuggestions(spec, 'prod')).toEqual([]);
  expect(spec).toEqual(before);
  for (const provider of ['aws', 'azure', 'railway']) {
    const r = projectSpecSchema.safeParse({ version: 1, project: 'other', environments: {
      live: { hosting: { provider }, alarms: true, alarmEmail: 'ops@example.org' },
    } });
    expect(r.error?.issues.some(issue => issue.path.includes('alarmEmail'))).toBe(true);
  }
});

it('reports the health signals that are unavailable for the selected resources only when enrolled', () => {
  const base = { hosting: { provider: 'azure' }, services: {} };
  const spec = projectSpecSchema.parse({ version: 1, project: 'shop', environments: {
    staging: { ...base, database: { provider: 'azure-postgres', automatedBackups: true }, alarms: true }, other: base,
  } });
  const action = (id: string, type: PlanAction['type'] = 'noop'): PlanAction => ({ id, type, resource: { kind: 'service', name: id, provider: 'azure' }, verified: true, reason: '' });
  const actions = [action('shared:network'), action('shared:registry', 'create'), action('identity:runtime', 'destroy'), action('monitor:dashboard'), action('new-provider-resource')];
  expect(runtimeMonitoringCoverage(spec, 'staging', actions).join(' ')).toMatch(/registry.*network|network.*registry/);
  expect(runtimeMonitoringCoverage(spec, 'staging', actions).join(' ')).not.toMatch(/identities|dashboard/);
  expect(runtimeMonitoringCoverage(spec, 'staging', actions).join(' ')).toContain('new-provider-resource');
  expect(runtimeMonitoringCoverage(spec, 'staging', actions).join(' ')).toContain('backup completion');
  expect(runtimeMonitoringCoverage(spec, 'other', actions)).toEqual([]);
});
