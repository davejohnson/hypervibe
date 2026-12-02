import { expect, it } from 'vitest';
import { recordNewDatabaseSettings, reviewSharedDatabasePlacements } from '../new-database-settings.js';
import type { CommandContext } from '../context.js';
import type { EnginePlanParams } from '../cloud-engines.js';

it.each(['azure', 'aws'])('keeps an unrelated dedicated %s database out of the selected plan', cloud => {
  const binding = { databasePlacement: 'dedicated' };
  const ctx = { repos: { environments: { findByProjectAndName: () => ({ platformBindings: { [cloud]: binding } }) } } } as unknown as CommandContext;
  const params = { project: { id: 'project' }, environmentName: 'shop', spec: { environments: {
    shop: { hosting: { provider: cloud }, database: { placement: 'dedicated' } },
    demo: { hosting: { provider: cloud }, database: { placement: 'app' } },
  } } } as unknown as EnginePlanParams;
  expect(reviewSharedDatabasePlacements(ctx, params).blocked).toEqual([]);
  expect(reviewSharedDatabasePlacements(ctx, { ...params, environmentName: 'demo' }).blocked).toHaveLength(1);
});

it.each(['aws', 'azure'])('stops a Git-edited spec from proposing a second %s server implicitly', cloud => {
  const production = { name: 'production', platformBindings: { [cloud]: { databasePlacement: 'dedicated' } } };
  const ctx = { repos: { environments: {
    findByProjectAndName: (_project: string, name: string) => name === 'production' ? production : undefined,
    findByProjectId: () => [production],
  } } } as unknown as CommandContext;
  const params = { project: { id: 'project' }, environmentName: 'staging', spec: { environments: {
    production: { hosting: { provider: cloud }, database: { provider: cloud === 'aws' ? 'rds' : 'azure-postgres' } },
    staging: { hosting: { provider: cloud }, database: { provider: cloud === 'aws' ? 'rds' : 'azure-postgres' } },
  } } } as unknown as EnginePlanParams;
  expect(reviewSharedDatabasePlacements(ctx, params).blocked).toEqual([expect.stringContaining('separate billable server')]);
  const productionPlan = reviewSharedDatabasePlacements(ctx, { ...params, environmentName: 'production' });
  // Azure plans its project's shared server even when a dedicated environment is selected.
  expect(productionPlan.blocked).toHaveLength(cloud === 'azure' ? 1 : 0);
  params.spec.environments.staging!.database!.placement = 'app';
  expect(reviewSharedDatabasePlacements(ctx, params).blocked).toEqual([]);
});

it.each(['aws', 'azure'])('ignores external databases when selecting the first %s app server', cloud => {
  const native = cloud === 'aws' ? 'rds' : 'azure-postgres';
  const spec = { environments: {
    external: { hosting: { provider: cloud }, database: { provider: 'external', placement: 'dedicated' } },
    staging: { hosting: { provider: cloud }, database: { provider: native } },
  } } as unknown as EnginePlanParams['spec'];
  recordNewDatabaseSettings(spec, undefined, {});
  expect(spec.environments.staging!.database!.placement).toBe('app');
});
