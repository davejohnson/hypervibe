import { expect, it } from 'vitest';
import { awsEngineProblems } from '../infrastructure-engine-aws.js';
import { buildAwsConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

const environment = { hosting: { provider: 'aws', region: 'eu-west-1' }, domain: 'example.com',
  dns: { provider: 'aws', zone: { id: 'Z123', name: 'example.com', accountId: '123456789012' } },
  services: { web: { startCommand: 'node server.js' } } };
const input = { accountId: '123456789012', region: 'eu-west-1', prefix: 'hv-example', environmentId: 'env-id',
  parameterPath: '/hypervibe/env-id/', customDomain: { domain: 'example.com', serviceName: 'web' } };

it('admits an apex hostname on one public AWS service and requests its certificate before routing traffic', () => {
  const spec = projectSpecSchema.parse({ version: 1, project: 'example', environments: { staging: environment } });
  expect(awsEngineProblems(spec, 'staging')).toEqual([]);
  const config = buildAwsConfiguration(input);
  expect(config.files['custom-domain.tf.json']).toMatchObject({ resource: {
    aws_acm_certificate: { site: { domain_name: 'example.com', region: 'us-east-1', validation_method: 'DNS' } },
  } });
  expect(config.resources['aws_cloudfront_distribution.site']).toBeUndefined();
});

it('keeps the native service intact and only creates a reviewed billable edge after issuance', () => {
  const service = { logicalName: 'web', resourceName: 'hv-example-web', initialImageUri: 'example/image:1', public: true };
  const origin = 'ex-app.ecs.eu-west-1.on.aws';
  const native = buildAwsConfiguration({ ...input, services: [service], customDomain: undefined });
  const edge = buildAwsConfiguration({ ...input, services: [service], customDomain: { domain: 'example.com', serviceName: 'web', origin } });
  expect(edge.files['tasks.tf.json']).toEqual(native.files['tasks.tf.json']);
  expect(edge.files['custom-domain.tf.json']).toMatchObject({ resource: { aws_cloudfront_distribution: { site: {
    aliases: ['example.com'], origin: [{ domain_name: origin, custom_origin_config: [{ origin_protocol_policy: 'https-only' }] }],
    viewer_certificate: [{ acm_certificate_arn: '${aws_acm_certificate.site.arn}', ssl_support_method: 'sni-only' }],
    default_cache_behavior: [{ allowed_methods: ['DELETE','GET','HEAD','OPTIONS','PATCH','POST','PUT'],
      cache_policy_id: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', origin_request_policy_id: 'b689b0a8-53d0-40ab-baf2-68738e2966ac' }],
  } } } });
  expect(edge.resources['aws_cloudfront_distribution.site']).toMatchObject({ kind: 'domain', billable: true, requiresConfirm: true });
  expect(edge.resources).not.toHaveProperty('aws_route53_record.site');
});

it('keeps unchanged AWS accounts on their existing access and bounds the optional policy to AWS IAM limits', async () => {
  const { deployPolicyDocument } = await import('../../adapters/providers/aws/aws-setup.client.js');
  expect(JSON.stringify(deployPolicyDocument(input.accountId))).not.toContain('cloudfront:');
  const optIn = JSON.stringify(deployPolicyDocument(input.accountId, true, true));
  expect(optIn).toContain('cloudfront:CreateDistribution');
  expect(optIn).not.toContain('cloudfront:*');
  expect(optIn.length).toBeLessThanOrEqual(6144);
});

it('includes CloudFront requests, delivery and existing DNS pricing in a domain launch cost review', async () => {
  const { estimateAwsMonthlyCost } = await import('../environment-costs.js');
  const spec = projectSpecSchema.parse({ version: 1, project: 'example', environments: { staging: environment } });
  const env = spec.environments.staging!;
  expect(estimateAwsMonthlyCost(env)).toContainEqual({ item: 'Custom HTTPS for example.com', estimate: expect.stringMatching(/CloudFront.*requests.*data.*DNS.*zone.*query/) });
  expect(estimateAwsMonthlyCost({ ...env, domain: undefined }).some(item => item.item.includes('Custom HTTPS'))).toBe(false);
});

it('reviews an existing exact traffic target and invalidates its alias approval when the provider changes the target or native ID', async () => {
  const { vi } = await import('vitest');
  const { reviewAwsAliasTraffic } = await import('../aws-engine-domain.js');
  const connections = await import('../../adapters/dns-observation/connections.js');
  const spec = projectSpecSchema.parse({ version: 1, project: 'example', environments: { staging: environment } });
  const dns = spec.environments.staging!.dns!;
  const current = { nativeId: 'existing-id', name: 'example.com', type: 'A', ttl: 60, values: ['192.0.2.24'] };
  const observeRecordSets = vi.fn(async (_name: string, type: string) => type === 'A' ? { status: 'present', value: [{ ...current }] } : { status: 'absent' });
  const connection = vi.spyOn(connections, 'resolveDnsConnection').mockResolvedValue({ connectionId: 'reviewed-connection', observer: {
    observeZone: async () => ({ status: 'present', value: { identity: { provider:'aws',zoneName:'example.com',zoneId:'Z123',scope:{accountId:'123456789012'} },
      visibility: 'public', nameservers: ['ns.example.net'], dnssec:'disabled' } }), observeRecordSets,
  } } as never);
  const review = () => reviewAwsAliasTraffic({} as never, {} as never, dns, 'example.com');
  try {
    const original = await review();
    expect(original).toMatchObject({ destinations: ['A 192.0.2.24'] });
    current.values = ['192.0.2.25'];
    expect(await review()).not.toEqual(original);
    current.values = ['192.0.2.24'];
    current.nativeId = 'another-record-id';
    expect(await review()).not.toEqual(original);
    observeRecordSets.mockRejectedValueOnce(new Error('permission denied'));
    expect(await review()).toHaveProperty('blocked');
  } finally { connection.mockRestore(); }
});

it('can continue an interrupted first apply from an owned ECS state row, and withholds the route until ACM issues the certificate', async () => {
  const { vi } = await import('vitest');
  const shared = await import('../engine-shared.js');
  const { observeAwsDomainRoutes } = await import('../aws-engine-domain.js');
  const { ACMClient, ListTagsForCertificateCommand } = await import('@aws-sdk/client-acm');
  const { CloudFrontClient } = await import('@aws-sdk/client-cloudfront');
  const { ECSClient } = await import('@aws-sdk/client-ecs');
  const id = 'a3075010-69a9-4550-aadc-6d3ef9688122';
  const cert = 'arn:aws:acm:us-east-1:123456789012:certificate/a657b128-b726-4db3-8065-847264bf19a7';
  const arn = 'arn:aws:ecs:eu-west-1:123456789012:service/hv-example/hv-example-web';
  const endpoint = 'ex-app.ecs.eu-west-1.on.aws';
  const tags = { 'managed-by':'hypervibe', 'hv-environment':id, 'hv-domain':'example.com', 'hv-service':'web' };
  const native = { values: {root_module: { resources: [
    { mode:'managed', type:'aws_acm_certificate', address:'aws_acm_certificate.site', values: {arn:cert,domain_name:'example.com',tags_all:tags} },
    { mode:'managed', type:'aws_ecs_express_gateway_service', address:'aws_ecs_express_gateway_service.web',
      values:{service_arn:arn,tags_all:tags, ingress_paths:[{access_type:'PUBLIC',endpoint}]} },
  ] } } };
  let status = 'PENDING_VALIDATION';
  const ctx = { auth:{}, prefix:'hv-example', environment:{id,platformBindings:{}},connection:{region:'eu-west-1', accountId:input.accountId},state:{},
    credentials:{accessKeyId:'test',secretAccessKey:'test',sessionToken:'test'} };
  const spec = projectSpecSchema.parse({ version:1, project:'example', environments:{ staging:environment } });
  const check = async () => {
    const read = await observeAwsDomainRoutes(ctx as never, [{ intent: input.customDomain, dns: spec.environments.staging!.dns!, retire: false }]);
    return 'blocked' in read ? read : read.domains.get(input.customDomain.domain)!;
  };
  const opened = vi.spyOn(shared,'openTofuEngine').mockResolvedValue({ inspectState: async ({project}: {project:(doc:unknown)=>unknown}) =>
    ({ok:true,present:true,value:project(native)}) } as never);
  const acm = vi.spyOn(ACMClient.prototype,'send').mockImplementation(async command => command instanceof ListTagsForCertificateCommand
    ? {Tags:Object.entries(tags).map(([Key,Value]) => ({Key,Value}))}
    : {Certificate:{ CertificateArn:cert, Status:status, Type:'AMAZON_ISSUED', DomainName:'example.com', SubjectAlternativeNames:['example.com'],
      DomainValidationOptions:[{DomainName:'example.com',ValidationMethod:'DNS',ResourceRecord:{Name:'_a.example.com.',Type:'CNAME',Value:'_b.acm-validations.aws.'}}] }});
  const edge = vi.spyOn(CloudFrontClient.prototype,'send').mockResolvedValue({ DistributionList:{Quantity:0,IsTruncated:false} } as never);
  const ecs = vi.spyOn(ECSClient.prototype,'send').mockResolvedValue({ service:{serviceArn:arn,status:{statusCode:'ACTIVE'},
    createdAt:new Date('2026-01-01'),tags:Object.entries(tags).map(([key,value])=>({key,value})),
    activeConfigurations:[{ingressPaths:[{endpoint,accessType:'PUBLIC'}]}]} } as never);
  try {
    expect(await check()).toMatchObject({ input:{domain:'example.com',serviceName:'web'}, observation:{serving:false,
      records:[{name:'_a.example.com',values:['_b.acm-validations.aws'],purpose:'verification',proxied:false}]} });
    expect((await check() as { input: { origin?: string } }).input.origin).toBeUndefined();
    status = 'ISSUED';
    expect(await check()).toMatchObject({ input:{origin:endpoint}, hasDistribution:false, observation:{serving:false} });
    native.values.root_module.resources[1]!.values.service_arn = arn.replace('hv-example-web', 'hv-example-api');
    ecs.mockResolvedValueOnce({ service:{serviceArn:arn.replace('hv-example-web', 'hv-example-api'),status:{statusCode:'ACTIVE'},
      createdAt:new Date('2026-01-01'),tags:Object.entries(tags).map(([key,value])=>({key,value})),
      activeConfigurations:[{ingressPaths:[{endpoint,accessType:'PUBLIC'}]}]} } as never);
    expect(await check()).toHaveProperty('blocked');
    native.values.root_module.resources[1]!.values.service_arn = arn;
    ctx.environment.platformBindings = { services:{web:{serviceId:arn,resourceCreatedAt:'2025-01-01T00:00:00.000Z'}} };
    expect(await check()).toHaveProperty('blocked');
  } finally { opened.mockRestore(); acm.mockRestore(); edge.mockRestore(); ecs.mockRestore(); }
});

it('routes the apex and www to web and API to its own public service with independent certificates and approvals', () => {
  const primary = { ...input.customDomain, origin: 'web.ecs.eu-west-1.on.aws' };
  const www = { domain: 'www.example.com', serviceName: 'web', origin: primary.origin, additional: true as const };
  const api = { domain: 'api.example.com', serviceName: 'api', origin: 'api.ecs.eu-west-1.on.aws', additional: true as const };
  const generate = (routes: typeof www[]) => buildAwsConfiguration({ ...input, customDomain: primary, customDomains: routes });
  const all = generate([www, api]);
  const native = (configuration: typeof all, domain: string) => {
    const distribution = Object.entries(configuration.resources).find(([, resource]) =>
      resource.name === domain + ' CloudFront HTTPS route');
    if (!distribution) throw new Error('Missing CloudFront route for ' + domain);
    const key = distribution[0].split('.')[1]!;
    const file = Object.values(configuration.files).find((file: any) => file.resource?.aws_cloudfront_distribution?.[key]) as any;
    return { address: distribution[0], action: distribution[1], certificate: configuration.resources['aws_acm_certificate.' + key],
      edge: file.resource.aws_cloudfront_distribution[key] };
  };
  const isolated = generate([api]);
  expect(all.files['custom-domain.tf.json']).toEqual(buildAwsConfiguration({ ...input, customDomain: primary }).files['custom-domain.tf.json']);
  for (const route of [primary, www, api]) {
    const { edge, address, action, certificate } = native(all, route.domain);
    expect(edge).toMatchObject({ aliases: [route.domain], depends_on: ['aws_ecs_express_gateway_service.' + route.serviceName],
      origin: [{ domain_name: route.origin }], viewer_certificate: [{ acm_certificate_arn: '${aws_acm_certificate.' + address.split('.')[1] + '.arn}' }] });
    expect(action.requiresConfirm).toBe(true);
    expect(certificate.requiresConfirm).toBe(true);
  }
  expect(new Set([primary, www, api].map(route => native(all, route.domain).action.actionId)).size).toBe(3);
  expect(native(isolated, api.domain)).toEqual(native(all, api.domain));
  expect(native(isolated, primary.domain)).toEqual(native(all, primary.domain));
});
