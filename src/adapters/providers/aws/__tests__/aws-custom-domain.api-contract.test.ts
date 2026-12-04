import { afterEach, expect, it, vi } from 'vitest';
import { ACMClient, ListCertificatesCommand } from '@aws-sdk/client-acm';
import { CloudFrontClient, ListDistributionsCommand } from '@aws-sdk/client-cloudfront';
import { awsCertificateProof, awsEdgeRoute, projectAwsDomainState, readAwsDomain } from '../aws-custom-domain.client.js';

// Synthetic AWS API fields from DescribeCertificate, GetDistribution and their list responses.
const scope = { domain: 'example.com', serviceName: 'web', accountId: '123456789012', region: 'eu-west-1', environmentId: 'env-id' };
const certificateArn = 'arn:aws:acm:us-east-1:123456789012:certificate/f0000000-0000-4000-8000-000000000001';
const distributionArn = 'arn:aws:cloudfront::123456789012:distribution/E123';
const state = { certificateArn, distributionArn };
const origin = 'ex-app.ecs.eu-west-1.on.aws';
const access = { region: scope.region, credentials: { accessKeyId: 'test', secretAccessKey: 'test', sessionToken: 'test' } };
const proof = { DomainName: 'example.com', ValidationMethod: 'DNS' as const, ResourceRecord: { Name: '_a.example.com.', Type: 'CNAME' as const, Value: '_b.x.acm-validations.aws.' } };
const cert = { CertificateArn: certificateArn, Type: 'AMAZON_ISSUED' as const, Status: 'PENDING_VALIDATION' as const,
  DomainName: 'example.com', SubjectAlternativeNames: ['example.com'], DomainValidationOptions: [proof] };
const edge = { ARN: distributionArn, DomainName: 'd123.cloudfront.net', Status: 'Deployed', DistributionConfig: {
  Enabled: true, Aliases: { Quantity: 1, Items: ['example.com'] }, Origins: { Quantity: 1, Items: [{ Id: 'public-web', DomainName: origin,
    CustomOriginConfig: { OriginProtocolPolicy: 'https-only' } }] }, CacheBehaviors: { Quantity: 0 }, ViewerCertificate: { ACMCertificateArn: certificateArn },
  DefaultCacheBehavior: { TargetOriginId: 'public-web', ViewerProtocolPolicy: 'redirect-to-https', CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
    OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac', AllowedMethods: { Items: ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'] } },
} };

afterEach(() => vi.restoreAllMocks());

it('returns the exact DNS proof while issuance is pending and retains it once issued', () => {
  const validation = { name: '_a.example.com', value: '_b.x.acm-validations.aws' };
  expect(awsCertificateProof(cert, state, scope)).toEqual({ issued: false, verification: validation });
  expect(awsCertificateProof({ ...cert, Status: 'ISSUED' }, state, scope)).toEqual({ issued: true, verification: validation });
  expect(() => awsCertificateProof({ ...cert, DomainValidationOptions: [{ ...proof, ResourceRecord: { ...proof.ResourceRecord, Name: '_a.other.com.' } }] }, state, scope)).toThrow(/validation CNAME/);
  expect(() => awsCertificateProof({ ...cert, CertificateArn: 'another' }, state, scope)).toThrow();
  expect(() => awsCertificateProof({ ...cert, Status: 'FAILED' }, state, scope)).toThrow();
});

it('withholds traffic for an in-progress deployment, a different origin or a different certificate', () => {
  expect(awsEdgeRoute(edge as never, state, scope, origin)).toBe('d123.cloudfront.net');
  expect(awsEdgeRoute({ ...edge, Status: 'InProgress' } as never, state, scope, origin)).toBeUndefined();
  expect(() => awsEdgeRoute(edge as never, state, scope, 'other.ecs.eu-west-1.on.aws')).toThrow();
  expect(() => awsEdgeRoute(edge as never, { ...state, certificateArn: 'different' }, scope, origin)).toThrow();
});

it('refuses an unbound alias on the next inventory page before it can request a duplicate certificate', async () => {
  const cf = vi.spyOn(CloudFrontClient.prototype, 'send')
    .mockResolvedValueOnce({ DistributionList: { Quantity: 0, IsTruncated: true, NextMarker: 'next' } } as never)
    .mockResolvedValueOnce({ DistributionList: { Quantity: 1, IsTruncated: false, Items: [{ Aliases: { Quantity: 1, Items: ['example.com'] } }] } } as never);
  const acm = vi.spyOn(ACMClient.prototype, 'send');
  await expect(readAwsDomain(access, scope, {})).rejects.toThrow(/claim/);
  expect(cf.mock.calls.every(([command]) => command instanceof ListDistributionsCommand)).toBe(true);
  expect(cf.mock.calls[1]![0].input).toMatchObject({ Marker: 'next' });
  expect(acm).not.toHaveBeenCalled();
});

it('requires an entire successful certificate inventory when state has no certificate', async () => {
  vi.spyOn(CloudFrontClient.prototype, 'send').mockResolvedValue({ DistributionList: { IsTruncated: false, Quantity: 0 } } as never);
  const acm = vi.spyOn(ACMClient.prototype, 'send').mockResolvedValueOnce({ CertificateSummaryList: [], NextToken: 'next' } as never).mockRejectedValueOnce(new Error('denied'));
  await expect(readAwsDomain(access, scope, {})).rejects.toThrow('denied');
  expect(acm.mock.calls.every(([command]) => command instanceof ListCertificatesCommand)).toBe(true);
});

it('checks the exact regional resource ARN, tag owner and state address before making live reads', () => {
  const tags = { 'hv-domain': scope.domain, 'hv-service': 'web', 'managed-by': 'hypervibe', 'hv-environment':'env-id' };
  const address = 'aws_ecs_express_gateway_service.web';
  const project = (arn: string, owner: string) => projectAwsDomainState({ values: {root_module:{ resources: [
    { address:'aws_acm_certificate.site', type:'aws_acm_certificate',mode:'managed', values:{ arn, domain_name: scope.domain, tags_all: {...tags,'hv-environment':owner} } },
  ]}}},scope,address);
  expect(project(certificateArn, 'env-id').certificateArn).toBe(certificateArn);
  expect(() => project(certificateArn.replace('us-east-1','eu-west-1'), 'env-id')).toThrow();
  expect(() => project(certificateArn, 'other')).toThrow();
});
