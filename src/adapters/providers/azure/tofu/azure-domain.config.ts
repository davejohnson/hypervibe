import { createHash } from 'node:crypto';
import { azureEngineBackend } from './azure-engine.backend.js';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';

export interface AzureDomainScope {
  domain: string;
  service: string;
  appId: string;
  appCreatedAt: string;
  environmentId: string;
  owner: string;
  validation: 'HTTP' | 'CNAME';
}
export interface AzureHostnameBinding { name: string; bindingType: 'Disabled' | 'SniEnabled'; certificateId?: string | null }
export const AZURE_HOSTNAME = 'azurerm_container_app_custom_domain.hostname';
export const AZURE_CERTIFICATE = 'azurerm_container_app_environment_managed_certificate.tls';
export const AZURE_SNI = 'azapi_resource_action.bind';
export const azureCertificateName = (scope: AzureDomainScope) =>
  'hv-' + createHash('sha256').update(JSON.stringify([scope.owner, scope.domain])).digest('hex').slice(0, 28);
export const azureCertificateId = (scope: AzureDomainScope) => scope.environmentId + '/managedCertificates/' + azureCertificateName(scope);

// AzAPI handles the final ingress PATCH. AzureRM 5.11 exposes a managed certificate ID
// on the hostname as computed-only. Existing environment states keep their provider set.
export const azureDomainBackend = {
  ...azureEngineBackend,
  providerRequirements: {
    azurerm: azureEngineBackend.providerRequirements.azurerm!,
    azapi: { source: 'azure/azapi', version: '2.13.0', lockHashes: [
      'h1:0ota48QvsJrOc4ap8FRj38sqib8t6hlP7ftpFnUwH6g=',
      'h1:74q0+Cyz55Y/uUtWOZ9e7XPuz0u9MdXkSvcXwlv5HGU=',
      'h1:9mKVTDH+CfDpDHcoureJvz9z61UsXdfj1EMluX9ab2U=',
      'h1:Ce5wGdxk8qCrF55v1tWKNlqvaEIxgqZSvByEVD/cn2s=',
      'h1:LYUEAcDIKUaTcBRfKKdf/RCgV7sS6pb+jOPqjB7edbE=',
      'h1:NaAmhEceEaukKVTu2mLPu31QegWj9o/rKy1euzOJ18A=',
      'h1:T00QDiADkE8YrGljbnUpWs6qjx4lwl6Em4HTFJ/iAgU=',
      'h1:kNAXNMVKyvQbtmeGave+U1ga2FrZhKGzzKY00kLvHP0=',
      'h1:ku+P4k/aRkBgH5XkfCfk+3j/xg1XX7nkd+Qmyhq8QvM=',
      'h1:kwPFUxbutc+GXSr/OJ1QbxwS+beaMXR5GmqVBxG9Y9U=',
      'h1:lfv2YmNnD0xpO/w3KE+0YPy3PThbhRjCwzjhNErJiHM=',
      'h1:naC78CzNHWv8ORfa3UzhN0SMV8IVDxeCd+LXQA/Zjqg=',
      'h1:s+frf06rtTVsoSsuNgfr1bLZeocgI1h7ON+h8+ooAx0=',
    ] },
  },
};

export function azureDomainConfiguration(scope: AzureDomainScope, connection: { subscriptionId: string; tenantId: string },
  desired: { hostname: boolean; certificate: boolean; bind: boolean }, siblings: readonly AzureHostnameBinding[] = []): EngineConfiguration {
  const resource: Record<string, unknown> = {};
  const name = scope.domain;
  if (desired.hostname) resource.azurerm_container_app_custom_domain = { hostname: {
    name, container_app_id: scope.appId,
    lifecycle: [{ ignore_changes: ['certificate_binding_type', 'container_app_environment_certificate_id'] }],
  } };
  if (desired.certificate) resource.azurerm_container_app_environment_managed_certificate = { tls: {
    name: azureCertificateName(scope), container_app_environment_id: scope.environmentId, subject_name: name,
    domain_control_validation: scope.validation, tags: { 'managed-by': 'hypervibe', 'hv-environment': scope.owner },
  } };
  if (desired.bind) resource.azapi_resource_action = { bind: {
    type: 'Microsoft.App/containerApps@2025-01-01', resource_id: scope.appId, method: 'PATCH',
    body: { properties: { configuration: { ingress: { customDomains: [...siblings,
      { name, bindingType: 'SniEnabled', certificateId: '${azurerm_container_app_environment_managed_certificate.tls.id}' },
    ] } } } },
    response_export_values: [], depends_on: [AZURE_HOSTNAME],
    // Invoke this action once. A sibling added later must never replay an old array.
    lifecycle: [{ ignore_changes: ['body'] }],
  } };
  return { files: { 'provider.tf.json': { provider: {
    azurerm: [{ subscription_id: connection.subscriptionId, tenant_id: connection.tenantId, resource_provider_registrations: 'none', features: [{}] }],
    azapi: [{ subscription_id: connection.subscriptionId, tenant_id: connection.tenantId, skip_provider_registration: true }],
  } }, 'domain.tf.json': { resource } }, resources: {
    [AZURE_HOSTNAME]: { kind: 'domain', name, actionId: 'azure-hostname:' + name, requiresConfirm: true },
    [AZURE_CERTIFICATE]: { kind: 'domain', name: name + ' managed certificate', actionId: 'azure-certificate:' + name, requiresConfirm: true },
    [AZURE_SNI]: { kind: 'domain', name: name + ' TLS binding', actionId: 'azure-tls:' + name, requiresConfirm: true },
  } };
}
