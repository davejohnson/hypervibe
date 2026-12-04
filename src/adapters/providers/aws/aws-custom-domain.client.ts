import { awsDomainResource } from '../../../domain/services/aws-domain-resource.js';
import { ACMClient, DescribeCertificateCommand, ListCertificatesCommand, ListTagsForCertificateCommand, type CertificateDetail } from '@aws-sdk/client-acm';
import { CloudFrontClient, GetDistributionCommand, ListDistributionsCommand, ListTagsForResourceCommand, type Distribution } from '@aws-sdk/client-cloudfront';
import { cloudFrontAliasZoneId } from '../../../domain/ports/dns.port.js';
import type { AwsAccess } from './aws-engine.client.js';
import { AWS_DOMAIN_CACHE_POLICY, AWS_DOMAIN_METHODS, AWS_DOMAIN_ORIGIN_POLICY } from './tofu/aws-custom-domain.config.js';

export interface AwsDomainScope { accountId: string; environmentId: string; region: string; domain: string; serviceName: string; additional?: true }
export interface AwsDomainState { certificateArn?: string; distributionArn?: string; serviceArn?: string }
export class AwsDomainEvidenceError extends Error {}
const fail = (message: string): never => { throw new AwsDomainEvidenceError(message); };
function hasScope(tags: Record<string, unknown>, scope: AwsDomainScope) {
  return tags['managed-by'] === 'hypervibe' && tags['hv-environment'] === scope.environmentId.toLowerCase()
    && tags['hv-domain'] === scope.domain && tags['hv-service'] === scope.serviceName;
}
const tagMap = (tags: { Key?: string; Value?: string }[] | undefined) => Object.fromEntries((tags ?? []).map(tag => [tag.Key, tag.Value]));
const normalized = (value?: string) => value?.toLowerCase().replace(/\.$/, '');

/** Inspect only owned engine addresses and project their exact identities, never raw state. */
export function projectAwsDomainState(document: unknown, scope: AwsDomainScope, serviceAddress: string): AwsDomainState {
  type Row = { address: string; mode: string; type: string; tainted?: boolean; values: Record<string, unknown> };
  const rows = (document as { values?: {root_module?: {resources?: Row[]}} })?.values?.root_module?.resources;
  if (!Array.isArray(rows)) throw new AwsDomainEvidenceError('The AWS environment state is incomplete.');
  function resource(address: string) {
    const matches = rows!.filter(row => row.address === address);
    if (!matches.length) return undefined;
    const row = matches[0]!;
    if (matches.length !== 1 || row.mode !== 'managed' || row.type !== address.split('.')[0] || row.tainted || !row.values) {
      throw new AwsDomainEvidenceError('A custom-domain resource has an ambiguous engine identity.');
    }
    return row.values;
  }
  const certificate = resource(awsDomainResource(scope.domain, scope.additional, 'certificate').address);
  const distribution = resource(awsDomainResource(scope.domain, scope.additional, 'distribution').address);
  const service = resource(serviceAddress);
  const owns = (value: Record<string, unknown>) => hasScope((value.tags_all ?? {}) as Record<string, unknown>, scope);
  if (certificate && (!owns(certificate) || certificate.domain_name !== scope.domain || typeof certificate.arn !== 'string'
    || !new RegExp('^arn:aws:acm:us-east-1:' + scope.accountId + ':certificate/[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$').test(certificate.arn))) {
    throw new AwsDomainEvidenceError('The saved AWS certificate belongs to a different domain, account or service. Preserve it and review domain removal before changing the hostname.');
  }
  if (distribution && (!certificate || !owns(distribution) || typeof distribution.id !== 'string' || !/^[A-Z0-9]+$/.test(distribution.id)
    || distribution.arn !== 'arn:aws:cloudfront::' + scope.accountId + ':distribution/' + distribution.id || distribution.hosted_zone_id !== cloudFrontAliasZoneId)) {
    throw new AwsDomainEvidenceError('The saved CloudFront distribution has no exact owned domain and certificate.');
  }
  if (service && (typeof service.service_arn !== 'string' || !service.service_arn.startsWith('arn:aws:ecs:' + scope.region + ':' + scope.accountId + ':service/')
    || !service.tags_all || (service.tags_all as Record<string,string>)['hv-environment'] !== scope.environmentId.toLowerCase()
    || (service.tags_all as Record<string,string>)['managed-by'] !== 'hypervibe')) throw new AwsDomainEvidenceError('The saved AWS web service has no exact environment owner.');
  return { certificateArn: certificate?.arn as string | undefined, distributionArn: distribution?.arn as string | undefined, serviceArn: service?.service_arn as string | undefined };
}

export function awsCertificateProof(certificate: CertificateDetail | undefined, state: AwsDomainState, scope: AwsDomainScope, retiring = false) {
  if (!certificate || certificate.CertificateArn !== state.certificateArn || normalized(certificate.DomainName) !== scope.domain
    || certificate.Type !== 'AMAZON_ISSUED' || certificate.SubjectAlternativeNames?.length !== 1 || normalized(certificate.SubjectAlternativeNames[0]) !== scope.domain) {
    throw new AwsDomainEvidenceError('AWS could not verify the current status and hostname of the exact managed certificate.');
  }
  if (certificate.Status && ['EXPIRED', 'FAILED', 'INACTIVE', 'REVOKED', 'VALIDATION_TIMED_OUT'].includes(certificate.Status)) {
    if (retiring) return { issued: false };
    throw new AwsDomainEvidenceError('ACM reports ' + certificate.Status + ' for the managed certificate. Remove the hostname from the spec and review DNS and certificate retirement before requesting a new certificate.');
  }
  if (!['ISSUED', 'PENDING_VALIDATION'].includes(certificate.Status ?? '') || certificate.DomainValidationOptions?.length !== 1) {
    throw new AwsDomainEvidenceError('AWS returned an incomplete certificate status or validation requirement.');
  }
  const option = certificate.DomainValidationOptions[0]!;
  const record = option.ResourceRecord, name = normalized(record?.Name), value = normalized(record?.Value);
  if (option.ValidationMethod !== 'DNS' || normalized(option.DomainName) !== scope.domain) throw new AwsDomainEvidenceError('The ACM validation method or hostname changed.');
  if (!record && certificate.Status === 'PENDING_VALIDATION') return { issued: false };
  if (record?.Type !== 'CNAME' || !name || !value || !name.endsWith('.' + scope.domain)
    || !/^_[a-z0-9-]+$/.test(name.slice(0, -scope.domain.length - 1)) || !/^_[a-z0-9-]+\.(?:[a-z0-9-]+\.)*acm-validations\.aws$/.test(value)) {
    throw new AwsDomainEvidenceError('ACM returned an incomplete validation CNAME for this hostname.');
  }
  return { issued: certificate.Status === 'ISSUED', verification: { name, value } };
}

export function awsEdgeRoute(edge: Distribution | undefined, state: AwsDomainState, scope: AwsDomainScope, origin: string) {
  const config = edge?.DistributionConfig;
  const target = config?.Origins?.Items?.[0], behaviour = config?.DefaultCacheBehavior;
  if (!edge || edge.ARN !== state.distributionArn || !edge.DomainName || !/^[a-z0-9]+\.cloudfront\.net$/.test(edge.DomainName)
    || !['Deployed','InProgress'].includes(edge.Status ?? '') || !config?.Enabled || config.Aliases?.Quantity !== 1 || config.Aliases.Items?.length !== 1 || config.Aliases.Items[0] !== scope.domain
    || config.ViewerCertificate?.ACMCertificateArn !== state.certificateArn || config.Origins?.Quantity !== 1 || config.Origins.Items?.length !== 1 || target?.DomainName !== origin || target.OriginPath
    || target?.CustomOriginConfig?.OriginProtocolPolicy !== 'https-only' || config.CacheBehaviors?.Quantity !== 0 || behaviour?.TargetOriginId !== target.Id
    || behaviour?.LambdaFunctionAssociations?.Quantity || behaviour?.FunctionAssociations?.Quantity || config.DefaultRootObject || config.OriginGroups?.Quantity
    || behaviour?.CachePolicyId !== AWS_DOMAIN_CACHE_POLICY || behaviour.OriginRequestPolicyId !== AWS_DOMAIN_ORIGIN_POLICY
    || behaviour.ViewerProtocolPolicy !== 'redirect-to-https' || behaviour.AllowedMethods?.Items?.slice().sort().join(',') !== AWS_DOMAIN_METHODS.join(',')) {
    throw new AwsDomainEvidenceError('The deployed CloudFront route, origin or certificate differs from the reviewed AWS service.');
  }
  return edge.Status === 'Deployed' ? edge.DomainName : undefined;
}

/** Read-only inventories live for one planning or apply attempt in one AWS account. */
export interface AwsDomainInventory {
  certificates?: Map<string, string[]>;
  aliases?: Set<string>;
}

async function listCertificates(acm: ACMClient, accountId: string, signal: AbortSignal) {
  const byDomain = new Map<string, string[]>();
  let next: string | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await acm.send(new ListCertificatesCommand({ NextToken: next, MaxItems: 1000, Includes: { keyTypes: ['RSA_2048'] } }), { abortSignal: signal });
    const certificates = result.CertificateSummaryList ?? fail('AWS returned an incomplete certificate inventory.');
    for (const cert of certificates) {
      const domain = normalized(cert.DomainName);
      if (!domain || !cert.CertificateArn?.startsWith('arn:aws:acm:us-east-1:' + accountId + ':certificate/')) {
        throw new AwsDomainEvidenceError('AWS returned incomplete certificate identities for this account.');
      }
      const arns = byDomain.get(domain) ?? [];
      arns.push(cert.CertificateArn);
      byDomain.set(domain, arns);
    }
    if (!result.NextToken) return byDomain;
    next = result.NextToken;
  }
  throw new AwsDomainEvidenceError('AWS certificate inventory exceeded the review limit.');
}

async function listAliases(edge: CloudFrontClient, signal: AbortSignal) {
  const aliases = new Set<string>();
  let marker: string | undefined;
  let inspected = 0;
  let declared = 0;
  for (let page = 0; page < 100; page++) {
    const list = (await edge.send(new ListDistributionsCommand({ Marker: marker, MaxItems: 100 }), { abortSignal: signal })).DistributionList;
    if (!list || typeof list.IsTruncated !== 'boolean' || !Number.isSafeInteger(list.Quantity) || list.Quantity! < (list.Items ?? []).length || (list.IsTruncated && (!list.NextMarker || list.NextMarker === marker))) {
      throw new AwsDomainEvidenceError('AWS returned an incomplete CloudFront hostname inventory.');
    }
    for (const item of list.Items ?? []) {
      if (!item.Aliases || item.Aliases.Quantity !== (item.Aliases.Items ?? []).length) throw new AwsDomainEvidenceError('AWS returned an incomplete CloudFront hostname inventory.');
      for (const alias of item.Aliases.Items ?? []) aliases.add(normalized(alias)!);
    }
    inspected += (list.Items ?? []).length;
    declared = Math.max(declared, list.Quantity!);
    if (!list.IsTruncated) {
      if (inspected < declared) throw new AwsDomainEvidenceError('AWS returned an incomplete CloudFront hostname inventory.');
      return aliases;
    }
    marker = list.NextMarker;
  }
  throw new AwsDomainEvidenceError('CloudFront hostname inventory exceeded the review limit.');
}

export async function readAwsDomain(access: AwsAccess, scope: AwsDomainScope, state: AwsDomainState, origin?: string, retiring = false, inventory: AwsDomainInventory = {}): Promise<{ issued: boolean; verification?: {name: string; value: string}; delivery?: string }> {
  const acm = new ACMClient({ ...access, region: 'us-east-1', maxAttempts: 2 });
  const edge = new CloudFrontClient({ ...access, region: 'us-east-1', maxAttempts: 2 });
  const options = { abortSignal: AbortSignal.timeout(30_000) };
  try {
    if (!state.distributionArn) {
      inventory.aliases ??= await listAliases(edge, options.abortSignal);
      if (inventory.aliases.has(scope.domain)) throw new AwsDomainEvidenceError('CloudFront already has a claim on this hostname. Preserve the existing route.');
    }
    if (!state.certificateArn) {
      inventory.certificates ??= await listCertificates(acm, scope.accountId, options.abortSignal);
      for (const arn of inventory.certificates.get(scope.domain) ?? []) {
        const { Tags } = await acm.send(new ListTagsForCertificateCommand({ CertificateArn: arn }), options);
        if (!Array.isArray(Tags) || tagMap(Tags)['hv-environment'] === scope.environmentId.toLowerCase()) {
          throw new AwsDomainEvidenceError('There is an AWS certificate for this environment without its saved ownership. Recover the original state before requesting another.');
        }
      }
      return { issued: false };
    }
    const [certificate, certificateTags] = await Promise.all([
      acm.send(new DescribeCertificateCommand({ CertificateArn: state.certificateArn }), options),
      acm.send(new ListTagsForCertificateCommand({ CertificateArn: state.certificateArn }), options),
    ]);
    if (!hasScope(tagMap(certificateTags.Tags), scope)) throw new AwsDomainEvidenceError('The ACM certificate ownership tags changed.');
    const proof = awsCertificateProof(certificate.Certificate, state, scope, retiring);
    if (!state.distributionArn) return proof;
    if (!origin || !retiring && !proof.issued) throw new AwsDomainEvidenceError('The CloudFront distribution no longer has its issued certificate and public origin.');
    const [distribution, edgeTags] = await Promise.all([
      edge.send(new GetDistributionCommand({ Id: state.distributionArn.split('/')[1] }), options),
      edge.send(new ListTagsForResourceCommand({ Resource: state.distributionArn }), options),
    ]);
    if (!hasScope(tagMap(edgeTags.Tags?.Items), scope)) throw new AwsDomainEvidenceError('The CloudFront distribution ownership tags changed.');
    return { ...proof, delivery: awsEdgeRoute(distribution.Distribution, state, scope, origin) };
  } finally { acm.destroy(); edge.destroy(); }
}
