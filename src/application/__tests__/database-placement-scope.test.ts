import { expect, it } from 'vitest';
import { reviewSharedDatabasePlacements } from '../new-database-settings.js';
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
