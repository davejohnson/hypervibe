import { createHash } from 'node:crypto';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';

export function googleFrontendName(environmentId: string, hostname: string): string {
  return 'hv-https-' + createHash('sha256').update(JSON.stringify([environmentId, hostname])).digest('hex').slice(0, 24);
}

/** The frontend is independent of serving DNS. DNS authorization permits certificate issuance while the previous route serves. */
export function addGoogleHttpsLoadBalancer(configuration: EngineConfiguration, environmentId: string, project: string,
  region: string, hostname: string, serviceKey?: string, phase: 'authorize' | 'certificate' | 'serve' = 'authorize') {
  const name = googleFrontendName(environmentId, hostname);
  const reference = (type: string, field = 'id') => '${' + type + '.https.' + field + '}';
  const resource: Record<string, { https: object }> = {};
  const add = (type: string, fields: object) => {
    configuration.resources[type + '.https'] = { actionId: 'google-https:' + hostname, kind: 'domain', name: hostname, billable: true, requiresConfirm: true };
    if (serviceKey) resource[type] = { https: { project, name, ...fields } };
  };
  add('google_certificate_manager_dns_authorization', { domain: hostname, type: 'PER_PROJECT_RECORD' });
  if (serviceKey && phase === 'authorize') {
    configuration.files['https-load-balancer.tf.json'] = { resource };
    return;
  }
  add('google_certificate_manager_certificate', { managed: [{ domains: [hostname], dns_authorizations: [reference('google_certificate_manager_dns_authorization')] }] });
  if (serviceKey && phase === 'certificate') {
    configuration.files['https-load-balancer.tf.json'] = { resource };
    return;
  }
  add('google_certificate_manager_certificate_map', {});
  add('google_certificate_manager_certificate_map_entry', { map: reference('google_certificate_manager_certificate_map', 'name'),
    hostname, certificates: [reference('google_certificate_manager_certificate')] });
  add('google_compute_region_network_endpoint_group', { region, network_endpoint_type: 'SERVERLESS',
    cloud_run: [{ service: '${google_cloud_run_v2_service.' + serviceKey + '.name}' }] });
  add('google_compute_backend_service', { protocol: 'HTTP', load_balancing_scheme: 'EXTERNAL_MANAGED',
    backend: [{ group: reference('google_compute_region_network_endpoint_group') }] });
  add('google_compute_url_map', { default_service: reference('google_compute_backend_service') });
  add('google_compute_target_https_proxy', { url_map: reference('google_compute_url_map'),
    certificate_map: '//certificatemanager.googleapis.com/' + reference('google_certificate_manager_certificate_map'),
    depends_on: ['google_certificate_manager_certificate_map_entry.https'] });
  add('google_compute_global_address', { address_type: 'EXTERNAL', ip_version: 'IPV4' });
  add('google_compute_global_forwarding_rule', { load_balancing_scheme: 'EXTERNAL_MANAGED', ip_protocol: 'TCP', port_range: '443',
    ip_address: reference('google_compute_global_address', 'address'), target: reference('google_compute_target_https_proxy') });
  if (serviceKey) configuration.files['https-load-balancer.tf.json'] = { resource };
}
