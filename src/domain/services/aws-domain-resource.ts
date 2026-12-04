import { createHash } from 'node:crypto';

/** The original single-host configuration owns .site. Extra hostnames keep their own addresses across spec edits. */
export function awsDomainResource(domain: string, additional: boolean | undefined, kind: 'certificate' | 'distribution') {
  const key = additional ? 'alias_' + createHash('sha256').update(domain).digest('hex') : 'site';
  const type = kind === 'certificate' ? 'aws_acm_certificate' : 'aws_cloudfront_distribution';
  return { key, address: type + '.' + key, actionId: 'domain:' + kind + (additional ? ':' + domain : ''),
    name: domain + (kind === 'certificate' ? ' HTTPS certificate' : ' CloudFront HTTPS route') };
}
