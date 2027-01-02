import { createHash } from 'node:crypto';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';

export function googleFrontendName(environmentId: string, hostname: string): string {
  return 'hv-https-' + createHash('sha256').update(JSON.stringify([environmentId, hostname])).digest('hex').slice(0, 24);
}

export function frontendHosts(environmentId: string, hostname: string, externalHostnames: string[] = []) {
  return [hostname, ...externalHostnames].map((domain, index) => {
    const name = googleFrontendName(environmentId, domain);
    const slot = index === 0 ? 'https' : 'https_' + name.slice(-24);
    return { domain, name, slot, address: 'google_certificate_manager_dns_authorization.' + slot };
  });
}

/** The frontend is independent of serving DNS. DNS authorization permits certificate issuance while the previous route serves. */
export function addGoogleHttpsLoadBalancer(configuration: EngineConfiguration, environmentId: string, project: string,
  region: string, hostname: string, serviceKey?: string, phase: 'authorize' | 'certificate' | 'serve' = 'authorize', redirectHttp = false,
  externalHostnames: string[] = [], cloudArmorPreview = false) {
  const hosts = frontendHosts(environmentId, hostname, externalHostnames);
  const name = googleFrontendName(environmentId, hostname);
  const reference = (type: string, field = 'id') => '${' + type + '.https.' + field + '}';
  const resource: Record<string, Record<string, object>> = {};
  const add = (type: string, fields: object, slot = 'https', enabled = true) => {
    const actionId = (type === 'google_compute_security_policy' ? 'google-armor-preview:'
      : slot === 'http_redirect' ? 'google-http-redirect:' : 'google-https:') + hostname;
    configuration.resources[type + '.' + slot] = { actionId, kind: 'domain', name: hosts.map(h => h.domain).join(', '), billable: true, requiresConfirm: true };
    if (serviceKey && enabled) (resource[type] ??= {})[slot] = { project, name: slot === 'http_redirect' ? name + '-http' : name, ...fields };
  };
  for (const host of hosts) add('google_certificate_manager_dns_authorization', { name: host.name, domain: host.domain, type: 'PER_PROJECT_RECORD' }, host.slot);
  if (serviceKey && phase === 'authorize') {
    configuration.files['https-load-balancer.tf.json'] = { resource };
    return;
  }
  add('google_certificate_manager_certificate', { managed: [{ domains: hosts.map(h => h.domain),
    dns_authorizations: hosts.map(h => '${' + h.address + '.id}') }] });
  if (serviceKey && phase === 'certificate') {
    configuration.files['https-load-balancer.tf.json'] = { resource };
    return;
  }
  add('google_certificate_manager_certificate_map', {});
  for (const host of hosts) add('google_certificate_manager_certificate_map_entry', {
    name: host.name, map: reference('google_certificate_manager_certificate_map', 'name'),
    hostname: host.domain, certificates: [reference('google_certificate_manager_certificate')] }, host.slot);
  add('google_compute_region_network_endpoint_group', { region, network_endpoint_type: 'SERVERLESS',
    cloud_run: [{ service: '${google_cloud_run_v2_service.' + serviceKey + '.name}' }] });
  // Keep the address mapped on opt-out so detach and deletion receive separate approval.
  add('google_compute_security_policy', { type: 'CLOUD_ARMOR', rule: [
    ...['sqli', 'xss'].map((id, index) => ({
      priority: 1000 + index, action: 'deny(403)', preview: true,
      match: [{ expr: [{ expression: `evaluatePreconfiguredWaf('${id}-v422-stable', {'sensitivity': 1})` }] }],
    })),
    { priority: 2147483647, action: 'allow', match: [{ versioned_expr: 'SRC_IPS_V1', config: [{ src_ip_ranges: ['*'] }] }] },
  ] }, 'https', cloudArmorPreview);
  add('google_compute_backend_service', { protocol: 'HTTP', load_balancing_scheme: 'EXTERNAL_MANAGED',
    ...(cloudArmorPreview && { security_policy: reference('google_compute_security_policy', 'self_link'),
      log_config: [{ enable: true, sample_rate: 1 }] }),
    backend: [{ group: reference('google_compute_region_network_endpoint_group') }] });
  add('google_compute_url_map', { default_service: reference('google_compute_backend_service') });
  add('google_compute_target_https_proxy', { url_map: reference('google_compute_url_map'),
    certificate_map: '//certificatemanager.googleapis.com/' + reference('google_certificate_manager_certificate_map'),
    depends_on: hosts.map(h => 'google_certificate_manager_certificate_map_entry.' + h.slot) });
  add('google_compute_global_address', { address_type: 'EXTERNAL', ip_version: 'IPV4' });
  add('google_compute_global_forwarding_rule', { load_balancing_scheme: 'EXTERNAL_MANAGED', ip_protocol: 'TCP', port_range: '443',
    ip_address: reference('google_compute_global_address', 'address'), target: reference('google_compute_target_https_proxy') });
  {
    const slot = 'http_redirect';
    const redirect = (domain: string) => [{ host_redirect: domain, https_redirect: true, strip_query: false,
      redirect_response_code: 'PERMANENT_REDIRECT' }];
    const extra = hosts.slice(1);
    add('google_compute_url_map', { default_url_redirect: redirect(hostname), ...(extra.length && {
      host_rule: extra.map(h => ({ hosts: [h.domain], path_matcher: h.name })),
      path_matcher: extra.map(h => ({ name: h.name, default_url_redirect: redirect(h.domain) })),
    }), depends_on: ['google_compute_global_forwarding_rule.https'] }, slot, redirectHttp);
    add('google_compute_target_http_proxy', { url_map: '$' + '{google_compute_url_map.http_redirect.id}' }, slot, redirectHttp);
    add('google_compute_global_forwarding_rule', { load_balancing_scheme: 'EXTERNAL_MANAGED', ip_protocol: 'TCP', port_range: '80',
      ip_address: reference('google_compute_global_address', 'address'), target: '$' + '{google_compute_target_http_proxy.http_redirect.id}' }, slot, redirectHttp);
  }
  if (serviceKey) configuration.files['https-load-balancer.tf.json'] = { resource };
}
