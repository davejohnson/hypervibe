import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { dnsHostnameSchema } from '../../../../domain/spec/dns.schema.js';
import { awsKey } from './aws-engine.config.js';

export const AWS_DOMAIN_CACHE_POLICY = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad'; // AWS CachingDisabled
export const AWS_DOMAIN_ORIGIN_POLICY = 'b689b0a8-53d0-40ab-baf2-68738e2966ac'; // AWS AllViewerExceptHostHeader
export const AWS_DOMAIN_METHODS = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT'];

export interface AwsDomainInput {
  domain: string;
  serviceName: string;
  /** Set only when ACM has issued the exact certificate and ECS confirms this public origin. */
  origin?: string;
}

export function addAwsCustomDomain(configuration: EngineConfiguration, input: AwsDomainInput): void {
  const domain = dnsHostnameSchema.parse(input.domain);
  const tags = { 'hv-domain': domain, 'hv-service': input.serviceName };
  const resource: Record<string, unknown> = {
    aws_acm_certificate: { site: { region: 'us-east-1', domain_name: domain, validation_method: 'DNS', tags } },
  };
  configuration.resources['aws_acm_certificate.site'] = { actionId: 'domain:certificate', kind: 'domain',
    name: domain + ' HTTPS certificate', requiresConfirm: true };
  if (input.origin) {
    const origin = dnsHostnameSchema.parse(input.origin);
    const originId = 'public-web';
    resource.aws_cloudfront_distribution = { site: {
      enabled: true, aliases: [domain], wait_for_deployment: true, tags,
      origin: [{ origin_id: originId, domain_name: origin,
        custom_header: [{ name: 'X-Forwarded-Host', value: domain }],
        custom_origin_config: [{ http_port: 80, https_port: 443, origin_protocol_policy: 'https-only', origin_ssl_protocols: ['TLSv1.2'] }] }],
      default_cache_behavior: [{ allowed_methods: AWS_DOMAIN_METHODS, cached_methods: ['GET', 'HEAD'],
        target_origin_id: originId, viewer_protocol_policy: 'redirect-to-https',
        cache_policy_id: AWS_DOMAIN_CACHE_POLICY, origin_request_policy_id: AWS_DOMAIN_ORIGIN_POLICY }],
      restrictions: [{ geo_restriction: [{ restriction_type: 'none' }] }],
      viewer_certificate: [{ acm_certificate_arn: '${aws_acm_certificate.site.arn}', ssl_support_method: 'sni-only', minimum_protocol_version: 'TLSv1.2_2021' }],
      depends_on: ['aws_ecs_express_gateway_service.' + awsKey(input.serviceName)],
    } };
    configuration.resources['aws_cloudfront_distribution.site'] = { actionId: 'domain:distribution', kind: 'domain',
      name: domain + ' CloudFront HTTPS route', requiresConfirm: true, billable: true };
  }
  configuration.files['custom-domain.tf.json'] = { resource };
}
