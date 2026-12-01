import { createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { z } from 'zod';
import { PublicDnsClient, normalizeDnsName } from '../../dns/public-dns.client.js';
import { ARM, AZURE_SCOPES, AZURE_TIMESTAMP, azureRest, type RestResult, type AzureTokenProvider } from './azure-ops.client.js';
import { azureCertificateId, type AzureDomainScope, type AzureHostnameBinding } from './tofu/azure-domain.config.js';
import { dnsHostnameSchema } from '../../../domain/spec/dns.schema.js';
import type { DesiredDnsRecord } from '../../../application/dns-engine.js';

const nativeId = z.string().min(1);
const resource = z.object({ id: nativeId, tags: z.record(z.string(), z.string()), systemData: z.object({ createdAt: z.string().regex(AZURE_TIMESTAMP) }) });
const nativeHostname = z.string().refine(name => name.trim() === name && dnsHostnameSchema.safeParse(name).success);
const appSchema = resource.extend({ properties: z.object({
  provisioningState: z.literal('Succeeded'), managedEnvironmentId: nativeId.optional(), environmentId: nativeId.optional(),
  customDomainVerificationId: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/),
  configuration: z.object({ ingress: z.object({ external: z.literal(true), fqdn: dnsHostnameSchema,
    customDomains: z.array(z.object({ name: nativeHostname, bindingType: z.enum(['Disabled', 'SniEnabled']), certificateId: nativeId.nullish() }).strict()).nullish(),
  }) }),
}) });
const envSchema = resource.extend({ properties: z.object({ provisioningState: z.literal('Succeeded'), staticIp: z.string().optional(),
  defaultDomain: dnsHostnameSchema, vnetConfiguration: z.object({ internal: z.boolean().optional() }).nullish() }) });
const certSchema = resource.extend({ properties: z.object({ subjectName: dnsHostnameSchema, domainControlValidation: z.string(), provisioningState: nativeId }) });
const sameId = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
export interface AzureDomainObservation {
  identity: string; records: DesiredDnsRecord[]; serving: boolean; ingressHostname: string; environmentIp: string;
  siblings: AzureHostnameBinding[]; attached: boolean; certificateCreatedAt?: string; certificate: 'absent' | 'issued' | 'pending' | 'failed'; fingerprint: string;
}

/** ARM resource paths can be reused. Correlate the exact workload creation, owner, shared environment and certificate. */
export async function readAzureDomain(tokens: AzureTokenProvider, scope: AzureDomainScope, sharedLabel: string,
  saved: readonly AzureDomainScope[] = [], reads = new Map<string, Promise<RestResult>>()): Promise<AzureDomainObservation | { blocked: string }> {
  try {
    const certificateId = azureCertificateId(scope);
    const get = (id: string) => {
      const key = id.toLowerCase();
      if (!reads.has(key)) reads.set(key, azureRest(tokens, AZURE_SCOPES.arm, 'GET', ARM + id + '?api-version=2025-01-01'));
      return reads.get(key)!;
    };
    const [rawApp, rawEnv, rawCert] = await Promise.all([get(scope.appId), get(scope.environmentId), get(certificateId)]);
    const app = appSchema.safeParse(rawApp.body), env = envSchema.safeParse(rawEnv.body);
    if (rawApp.status !== 200 || !app.success || !sameId(app.data.id, scope.appId) || app.data.systemData.createdAt !== scope.appCreatedAt
      || app.data.tags['managed-by'] !== 'hypervibe' || app.data.tags['hv-environment'] !== scope.owner
      || !sameId(app.data.properties.environmentId ?? app.data.properties.managedEnvironmentId, scope.environmentId))
      return { blocked: 'Azure could not verify the original public Container App and its environment.' };
    if (rawEnv.status !== 200 || !env.success || !sameId(env.data.id, scope.environmentId) || env.data.tags['managed-by'] !== 'hypervibe'
      || env.data.tags['hv-shared'] !== sharedLabel || env.data.properties.vnetConfiguration?.internal === true)
      return { blocked: 'Azure could not verify the public Container Apps environment and its owner.' };
    const ingress = app.data.properties.configuration.ingress;
    if (ingress.fqdn !== scope.appId.split('/').at(-1)?.toLowerCase() + '.' + env.data.properties.defaultDomain)
      return { blocked: 'The app ingress hostname does not belong to the reviewed Container Apps environment.' };
    const entries = ingress.customDomains ?? [];
    const domains = new Map(entries.map(entry => [normalizeDnsName(entry.name), entry]));
    if (domains.size !== entries.length) return { blocked: 'Azure returned duplicate hostname bindings on this app.' };
    for (const [name, entry] of domains) {
      const owner = name === scope.domain ? scope : saved.find(s => s.domain === name && sameId(s.appId, scope.appId)
        && s.owner === scope.owner && s.appCreatedAt === scope.appCreatedAt && sameId(s.environmentId, scope.environmentId));
      if (!owner) return { blocked: 'The app has a hostname outside the saved Hypervibe bindings. Preserve its existing ingress configuration.' };
      if (entry.bindingType === 'SniEnabled' ? !sameId(entry.certificateId, azureCertificateId(owner)) : entry.certificateId)
        return { blocked: 'A hostname is bound to another certificate. Preserve the existing attachment.' };
    }
    const binding = domains.get(scope.domain);
    const siblings = entries.filter(d => d !== binding).sort((a, b) => a.name.localeCompare(b.name));
    let certificate: AzureDomainObservation['certificate'] = 'absent';
    let certCreation: string | undefined;
    if (rawCert.status !== 404) {
      const cert = certSchema.safeParse(rawCert.body);
      if (rawCert.status !== 200 || !cert.success || !sameId(cert.data.id, certificateId) || cert.data.properties.subjectName !== scope.domain
        || cert.data.tags['managed-by'] !== 'hypervibe' || cert.data.tags['hv-environment'] !== scope.owner
        || cert.data.properties.domainControlValidation.toUpperCase() !== scope.validation)
        return { blocked: 'Azure could not verify the managed certificate identity, owner and subject.' };
      certCreation = cert.data.systemData.createdAt;
      const status = cert.data.properties.provisioningState.toLowerCase();
      certificate = status === 'succeeded' ? 'issued' : ['failed', 'canceled', 'cancelled', 'deleted'].includes(status) ? 'failed' : 'pending';
    }
    const apex = scope.validation === 'HTTP';
    const environmentIp = env.data.properties.staticIp;
    if (!environmentIp || !isIPv4(environmentIp)) return { blocked: 'Azure did not return the public environment IPv4 address.' };
    const route = apex ? environmentIp : ingress.fqdn;
    const records: DesiredDnsRecord[] = [
      { key: 'azure_verification', purpose: 'verification', name: 'asuid.' + scope.domain, type: 'TXT', values: [app.data.properties.customDomainVerificationId], ttl: 300, proxied: false },
      { key: 'azure_traffic', purpose: 'traffic', name: scope.domain, type: apex ? 'A' : 'CNAME', values: [route], ttl: 300, proxied: false },
    ];
    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const identity = digest([scope, env.data.systemData.createdAt, ingress.fqdn, environmentIp, records]);
    const serving = binding?.bindingType === 'SniEnabled' && certificate === 'issued';
    return { identity, records, serving, siblings, ingressHostname: ingress.fqdn, environmentIp, attached: Boolean(binding), certificate, certificateCreatedAt: certCreation, fingerprint: digest([identity, binding, certificate, certCreation, ...siblings]) };
  } catch { return { blocked: 'Azure domain identities could not be read completely. Review the connection and plan again.' }; }
}

export async function azureDomainDnsReady(records: DesiredDnsRecord[], dns = new PublicDnsClient()): Promise<boolean> {
  const checks = await Promise.all(records.map(async record => {
    const type = record.type === 'TXT' ? 16 : record.type === 'A' ? 1 : 5;
    const response = await dns.query(record.name, type, AbortSignal.timeout(15_000));
    if (response.status !== 'known' || response.code !== 0) return false;
    if (type === 1) {
      // A cached AAAA or CNAME at the apex can still route a client to the previous origin.
      if (response.answers.some(a => a.type === 5 && normalizeDnsName(a.name) === record.name)) return false;
      const ipv6 = await dns.query(record.name, 28, AbortSignal.timeout(15_000));
      if (ipv6.status !== 'known' || ![0, 3].includes(ipv6.code) || ipv6.answers.length) return false;
    }
    const values = response.answers.filter(a => a.type === type && normalizeDnsName(a.name) === record.name)
      .map(a => type === 16 ? a.data.replace(/^"(.*)"$/, '$1') : normalizeDnsName(a.data));
    return (type === 16 || values.length === 1) && values.includes(record.values[0]!);
  }));
  return checks.every(Boolean);
}

/** Traffic may already have moved. Keep the claim while the public resolver sees this Azure origin or cannot answer. */
export async function azureDomainRouteRetired(domain: string, native: Pick<AzureDomainObservation, 'ingressHostname' | 'environmentIp'>, dns = new PublicDnsClient()): Promise<boolean> {
  const reads = await Promise.all(([1, 5, 28] as const).map(type => dns.query(domain, type, AbortSignal.timeout(15_000))));
  return reads.every(read => read.status === 'known' && [0, 3].includes(read.code) && !read.answers.some(answer =>
    answer.type === 1 && answer.data === native.environmentIp || answer.type === 5 && normalizeDnsName(answer.data) === native.ingressHostname));
}
