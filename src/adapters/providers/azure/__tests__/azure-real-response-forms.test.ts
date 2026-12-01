import { afterEach, expect, it, vi } from 'vitest';
import * as ops from '../azure-ops.client.js';
import { AZURE_TIMESTAMP, sameAzureLocation } from '../azure-ops.client.js';
import { observeAzureManualIdentity } from '../azure-release-observation.js';

afterEach(() => { vi.restoreAllMocks(); });

// Copied from a real Container App read on 2026-12-01 (subscription and names replaced).
const id = '/subscriptions/00000000-0000-4000-8000-000000000000/resourceGroups/hv-app/providers/Microsoft.App/containerApps/hv-app-web';
const environment = '/subscriptions/00000000-0000-4000-8000-000000000000/resourceGroups/hv-app/providers/Microsoft.App/managedEnvironments/hv-app';
const real = { id, location: 'West US 2', systemData: { createdAt: '2026-12-01T06:10:33.4291288' }, tags: { 'hv-environment': '11111111-1111-4111-8111-111111111111', 'managed-by': 'hypervibe' },
  properties: { environmentId: environment, template: { containers: [{ name: 'app', image: 'registry.azurecr.io/app@sha256:' + 'a'.repeat(64) }] } } };
const bound = { serviceId: id, workloadKind: 'web', resourceType: 'container-app' as const, region: 'westus2', managedEnvironmentId: environment, ownerEnvironmentId: '11111111-1111-4111-8111-111111111111' };
const answer = (body: Record<string, unknown>) => vi.spyOn(ops, 'azureRest').mockResolvedValue({ status: 200, body } as never);

it('reads the identity of a workload from the answer real Azure gives', async () => {
  answer(real);
  await expect(observeAzureManualIdentity({} as never, bound)).resolves.toMatchObject({ owner: '11111111-1111-4111-8111-111111111111', createdAt: '2026-12-01T06:10:33.4291288' });
});

it('still refuses another region, another owner and a time that is not one', async () => {
  answer({ ...real, location: 'East US 2' });
  await expect(observeAzureManualIdentity({} as never, bound)).rejects.toThrow();
  answer({ ...real, tags: { 'hv-environment': 'someone-else', 'managed-by': 'hypervibe' } });
  await expect(observeAzureManualIdentity({} as never, bound)).rejects.toThrow();
  answer({ ...real, systemData: { createdAt: 'yesterday' } });
  await expect(observeAzureManualIdentity({} as never, bound)).rejects.toThrow();
});

it('treats a location name and its display name as the same place, and nothing else', () => {
  expect(sameAzureLocation('West US 2', 'westus2')).toBe(true);
  expect(sameAzureLocation('westus2', 'westus2')).toBe(true);
  expect(sameAzureLocation('West US', 'westus2')).toBe(false);
  expect(sameAzureLocation(undefined, 'westus2')).toBe(false);
});

it('accepts a creation time with or without a zone', () => {
  for (const value of ['2026-12-01T06:10:33.4291288', '2026-12-01T06:10:33Z', '2026-12-01T06:10:33.42+00:00']) expect(AZURE_TIMESTAMP.test(value)).toBe(true);
  for (const value of ['2026-12-01', '06:10:33', '2026-12-01T06:10:33 UTC']) expect(AZURE_TIMESTAMP.test(value)).toBe(false);
});
