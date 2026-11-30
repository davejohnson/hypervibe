import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { addRecoveryCopy, type DatabaseRecoverySource } from '../../database-restore-copy.js';

export interface AzureRecoverySource extends DatabaseRecoverySource {
  sharedLabel: string;
  ownerEnvironmentId?: string;
  privateSubnetId: string;
  dnsZoneId: string;
  principalId: string;
  principalName: string;
}

export function addAzureRecoveryCopy(configuration: EngineConfiguration,
  placement: { resourceGroup: string; location: string; tenantId: string }, source?: AzureRecoverySource): void {
  const server = 'azurerm_postgresql_flexible_server.restore_copy';
  addRecoveryCopy(configuration, [server, 'azurerm_private_endpoint.restore_copy',
    'azurerm_postgresql_flexible_server_active_directory_administrator.restore_copy'], source, (name, recovery) => {
    if (!('at' in recovery.point)) throw new Error('Azure PostgreSQL restores require a recovery time.');
    const placed = { resource_group_name: placement.resourceGroup, location: placement.location };
    const db = 'data.azurerm_postgresql_flexible_server.restore_source';
    const ownerTag = recovery.ownerEnvironmentId ? 'hv-environment' : 'hv-shared';
    return { data: { azurerm_postgresql_flexible_server: { restore_source: {
      name: recovery.source.split('/').at(-1), resource_group_name: placement.resourceGroup,
    } } }, resource: {
      azurerm_postgresql_flexible_server: { restore_copy: {
        ...placed, name, create_mode: 'PointInTimeRestore', source_server_id: recovery.source,
        point_in_time_restore_time_in_utc: recovery.point.at, public_network_access_enabled: false,
        authentication: [{ active_directory_auth_enabled: true, password_auth_enabled: true, tenant_id: placement.tenantId }],
        lifecycle: [{ create_before_destroy: true, ignore_changes: ['zone'], precondition: [{
          condition: '${lower(' + db + '.id) == lower(' + JSON.stringify(recovery.source) + ') && lookup(' + db
            + '.tags, "managed-by", "") == "hypervibe" && lookup(' + db + '.tags, ' + JSON.stringify(ownerTag) + ', "") == ' + JSON.stringify(recovery.ownerEnvironmentId ?? recovery.sharedLabel) + '}',
          error_message: 'The PostgreSQL server must belong to this project in the selected subscription and resource group.',
        }] }],
      } },
      azurerm_private_endpoint: { restore_copy: { ...placed, name, lifecycle: [{ create_before_destroy: true }], subnet_id: recovery.privateSubnetId,
        private_service_connection: [{ name: 'postgres', private_connection_resource_id: '${azurerm_postgresql_flexible_server.restore_copy.id}',
          subresource_names: ['postgresqlServer'], is_manual_connection: false }],
        private_dns_zone_group: [{ name: 'default', private_dns_zone_ids: [recovery.dnsZoneId] }],
      } },
      azurerm_postgresql_flexible_server_active_directory_administrator: { restore_copy: {
        lifecycle: [{ create_before_destroy: true }], resource_group_name: placement.resourceGroup, server_name: '${azurerm_postgresql_flexible_server.restore_copy.name}',
        tenant_id: placement.tenantId, object_id: recovery.principalId, principal_name: recovery.principalName, principal_type: 'ServicePrincipal',
      } },
    } };
  });
}
