import { azureEngineAuthentication } from '../tofu/azure-engine.backend.js';
import { expect, it } from 'vitest';
import { azureProjectStoreConfiguration } from '../tofu/azure-project-state.js';
import { projectStateConfiguration } from '../../project-engine-state.js';

it('places infrastructure records outside the resource group GitHub can change', () => {
  const store = { provider: 'azure' as const, resourceGroup: 'hv-app', account: 'hvst' + 'a'.repeat(20), vault: 'hv-st-' + 'a'.repeat(18),
    tenant: '11111111-1111-4111-8111-111111111111', subscription: '22222222-2222-4222-8222-222222222222' };
  const config = azureProjectStoreConfiguration(store, 'eastus', '33333333-3333-4333-8333-333333333333');
  const group = 'hv-state-' + 'a'.repeat(20);
  expect(config.files['project-state.tf.json']).toMatchObject({ resource: {
    azurerm_storage_account: { state: { resource_group_name: group } }, azurerm_key_vault: { state: { resource_group_name: group } } } });
  expect(Object.keys(config.resources)).not.toContain('azurerm_role_assignment.state');
  expect(projectStateConfiguration(store, { provider: 'azure', partition: 'environment', environmentId: 'environment', projectId: 'project' }).backend.azurerm?.resource_group_name).toBe(group);
});

it('requires separate current credentials for the bound Azure group and redacts both secrets', () => {
  const connection = { tenantId: 'tenant', subscriptionId: 'subscription', resourceGroup: 'hv-app', location: 'eastus',
    clientId: 'release', deployPrincipalId: 'release-principal', clientSecret: 'release-secret', clientSecretExpiresAt: '2099-01-01T00:00:00Z' };
  const group = 'hv-state-' + 'a'.repeat(20);
  const state = { resourceGroup: group, clientId: 'operator', principalId: 'operator-principal', clientSecret: 'operator-secret', clientSecretExpiresAt: connection.clientSecretExpiresAt };
  const backend = { azurerm: { resource_group_name: group } };
  const config = { files: {}, resources: {} };
  for (const access of [undefined, { ...state, resourceGroup: 'other' }, { ...state, principalId: connection.deployPrincipalId },
    { ...state, clientId: connection.clientId }, { ...state, clientSecretExpiresAt: '2000-01-01T00:00:00Z' }]) {
    expect(() => azureEngineAuthentication({ ...connection, projectStateAccess: access }).projectSession!(backend, config)).toThrow(/Connect your Azure account/);
  }
  const auth = azureEngineAuthentication({ ...connection, projectStateAccess: state });
  expect(auth.redact).toEqual([connection.clientSecret, state.clientSecret]);
  expect(auth.projectSession!(backend, config).env.ARM_CLIENT_SECRET).toBe(state.clientSecret);
  expect(auth.env.ARM_CLIENT_SECRET).toBe(connection.clientSecret);
});
