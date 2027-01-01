import { googleOperatorToken, parseImpersonationCredential } from '../providers/gcp/gcp-project-operator.js';
import { getDefaultAdminAccessToken } from '../../domain/services/cloud-prepare.execute.js';
import { googleAuthError } from '../providers/gcp/google-key-rejection.js';
import { RejectedCloudCredential } from '../../domain/errors/rejected-cloud-credential.js';
import { isRejectedAwsKey } from '../providers/aws/tofu/aws-engine.backend.js';
import { azureDeployToken } from '../providers/azure/azure-engine.adapter.js';
import { createHash } from 'node:crypto';
import { GoogleAuth } from 'google-auth-library';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { Route53Client } from '@aws-sdk/client-route-53';
import { z } from 'zod';
import type { CommandContext } from '../../application/context.js';
import type { Connection } from '../../domain/entities/connection.entity.js';
import type { DnsProvider, DnsZoneIdentity, DnsZoneObservation } from '../../domain/ports/dns.port.js';
import type { EngineAuthentication } from '../../domain/ports/infrastructure-engine.port.js';
import { missingCloudflarePluginMessage } from '../../domain/plan/cloudflare-plugin.contract.js';
import { getActiveCloudflareIntegration } from '../../domain/registry/cloudflare-integration.registry.js';
import { HttpDnsObserver, type DnsObserver } from './http-observer.js';
import { AwsDnsObserver } from './aws-observer.js';

export const gcpDnsCredentialsSchema = z.object({
  authMode: z.enum(['default', 'serviceAccount']).default('serviceAccount'),
  projectId: z.string().min(1).optional(), credentials: z.string().min(1).optional(),
}).refine(value => value.authMode === 'default' || !!value.credentials, 'A saved service account or Google Application Default Credentials is required.');
export const route53CredentialsSchema = z.object({
  authMode: z.enum(['default', 'static']).default('static'),
  accountId: z.string().regex(/^\d{12}$/).optional(), accessKeyId: z.string().min(1).optional(),
  secretAccessKey: z.string().min(1).optional(), sessionToken: z.string().min(1).optional(),
}).refine(value => value.authMode === 'default' || (!!value.accessKeyId && !!value.secretAccessKey), 'A saved AWS access key or the AWS default credential chain is required.');
export const azureDnsCredentialsSchema = z.object({
  authMode: z.enum(['servicePrincipal', 'default']).default('servicePrincipal'),
  subscriptionId: z.string().uuid(), tenantId: z.string().uuid().optional(), clientId: z.string().uuid().optional(), clientSecret: z.string().min(1).optional(),
}).refine(value => value.authMode === 'default' || (!!value.tenantId && !!value.clientId && !!value.clientSecret), 'The Azure DNS engine needs a saved service principal connection.');

export const DNS_CONNECTION_PROVIDERS: Record<DnsProvider, readonly string[]> = {
  cloudflare: ['cloudflare'], gcp: ['gcp-dns', 'cloudrun', 'gcs'], aws: ['route53', 's3'], azure: ['azure-dns', 'azureblob'],
};

export interface DnsAuthenticationDependencies {
  fetch?: typeof fetch;
  googleToken?: (credentials: Record<string, unknown>) => Promise<string>;
  /** Only zone discovery needs the credential's default project when the connection has no explicit project. */
  discoverGoogleProject?: boolean;
  awsCredentials?: () => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }>;
  awsAccount?: (credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }) => Promise<string>;
  route53Client?: (credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }) => Route53Client;
  azureToken?: (credentials: Record<string, unknown>) => Promise<string>;
}

/** Private material is returned only to engine orchestration, never a command result. */
export async function dnsAuthentication(provider: DnsProvider, values: Record<string, unknown>, dependencies: DnsAuthenticationDependencies = {}, onCredentialRejected?: () => boolean): Promise<{
  auth: EngineAuthentication; token?: string; awsAccountId?: string; route53?: Route53Client; projectId?: string; subscriptionId?: string;
}> {
  if (provider === 'cloudflare') {
    const token = z.string().min(1).parse(values.apiToken);
    return { token, auth: { env: { CLOUDFLARE_API_TOKEN: token }, redact: [token] } };
  }
  if (provider === 'gcp') {
    const credentials = gcpDnsCredentialsSchema.parse(values);
    const serviceAccount = credentials.credentials ? JSON.parse(credentials.credentials) as Record<string, unknown> : undefined;
    const scope = 'https://www.googleapis.com/auth/cloud-platform';
    // A keyless project connection identifies the deployment account. It cannot sign a JWT.
    if (serviceAccount?.auth_mode === 'impersonation') {
      const operator = parseImpersonationCredential(serviceAccount);
      if (!operator || credentials.authMode !== 'serviceAccount' || operator.project_id !== credentials.projectId) {
        throw new Error('The saved Google DNS deployment identity does not match the project.');
      }
      const { token } = await googleOperatorToken(
        { deployment: { email: operator.client_email, id: operator.service_account_unique_id } },
        await getDefaultAdminAccessToken(), scope,
      );
      return { token, projectId: operator.project_id, auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token }, redact: [token] } };
    }
    const auth = new GoogleAuth({ scopes: [scope], ...(serviceAccount ? { credentials: serviceAccount } : {}) });
    const token = await (dependencies.googleToken ? dependencies.googleToken(credentials) : auth.getAccessToken()).catch(error => {
      throw googleAuthError(error, serviceAccount ? onCredentialRejected : undefined);
    });
    if (!token) throw new Error('Google authentication did not return an access token.');
    let projectId = credentials.projectId;
    if (!projectId && dependencies.discoverGoogleProject) {
      // GoogleAuth prefers shell project overrides even when passed a specific service account.
      if (serviceAccount && typeof serviceAccount.project_id === 'string') projectId = serviceAccount.project_id;
      else if (!serviceAccount && credentials.authMode === 'default') projectId = await auth.getProjectId();
    }
    return { token, projectId, auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token }, redact: [token, ...(credentials.credentials ? [credentials.credentials] : [])] } };
  }
  if (provider === 'aws') {
    const saved = route53CredentialsSchema.parse(values);
    const credentials = saved.authMode === 'default' ? await (dependencies.awsCredentials ?? defaultProvider())()
      : { accessKeyId: saved.accessKeyId!, secretAccessKey: saved.secretAccessKey!, ...(saved.sessionToken ? { sessionToken: saved.sessionToken } : {}) };
    const account = await (dependencies.awsAccount ? dependencies.awsAccount(credentials)
      : new STSClient({ region: 'us-east-1', credentials }).send(new GetCallerIdentityCommand({})).then(result => result.Account)).catch(error => {
        if (saved.authMode !== 'default' && !credentials.sessionToken && isRejectedAwsKey(error) && onCredentialRejected?.()) throw new RejectedCloudCredential('AWS');
        throw error;
      });
    if (!account || !/^\d{12}$/.test(account) || (saved.accountId && saved.accountId !== account)) throw new Error('AWS account identity could not be verified.');
    const env = { AWS_ACCESS_KEY_ID: credentials.accessKeyId, AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_REGION: 'us-east-1', AWS_DEFAULT_REGION: 'us-east-1', ...(credentials.sessionToken ? { AWS_SESSION_TOKEN: credentials.sessionToken } : {}) };
    return { awsAccountId: account, route53: dependencies.route53Client?.(credentials) ?? new Route53Client({ region: 'us-east-1', credentials }),
      auth: { env, redact: [credentials.accessKeyId, credentials.secretAccessKey, ...(credentials.sessionToken ? [credentials.sessionToken] : [])] } };
  }
  const saved = azureDnsCredentialsSchema.parse(values);
  // An ARM bearer token cannot authenticate the AzureRM engine. Do not silently use the CLI or invent an access-token environment variable.
  if (saved.authMode === 'default') throw new Error('Azure DNS engine authentication requires a verified saved service principal; the Azure default credential chain is not yet supported by the engine.');
  const token = dependencies.azureToken ? await dependencies.azureToken(saved)
    : await azureDeployToken({ tenantId: saved.tenantId!, clientId: saved.clientId!, clientSecret: saved.clientSecret! }, dependencies.fetch ?? fetch, undefined, onCredentialRejected);
  if (!token) throw new Error('Azure authentication did not return an access token.');
  return { token, subscriptionId: saved.subscriptionId, auth: { env: { ARM_SUBSCRIPTION_ID: saved.subscriptionId,
    ARM_TENANT_ID: saved.tenantId!, ARM_CLIENT_ID: saved.clientId!, ARM_CLIENT_SECRET: saved.clientSecret!, ARM_USE_CLI: 'false' },
    redact: [saved.clientSecret!, token] } };
}

function connectionRank(connection: Connection, scopeHints: string[], explicit?: string): number | null {
  if (connection.status !== 'verified') return null;
  if (explicit !== undefined) return connection.scope === explicit || (!connection.scope && explicit === 'global') ? 0 : null;
  if (connection.scope === null) return 2;
  if (scopeHints.includes(connection.scope)) return 0;
  return scopeHints.some(hint => connection.scope!.endsWith('/*') && hint.startsWith(connection.scope!.slice(0, -1))) ? 1 : null;
}

/** Use the same repository/domain scope and provider alias priority for discovery and apply. */
export function selectDnsConnection(context: Pick<CommandContext, 'repos'>, provider: DnsProvider, scopeHints: string[], connectionScope?: string):
  { connection: Connection } | { blocked: string } | undefined {
  const providers = DNS_CONNECTION_PROVIDERS[provider];
  const candidates = providers.flatMap(provider => context.repos.connections.findAllByProvider(provider))
    .map(connection => ({ connection, rank: connectionRank(connection, scopeHints, connectionScope) }))
    .filter((item): item is { connection: Connection; rank: number } => item.rank !== null)
    .sort((a, b) => a.rank - b.rank || Number(b.connection.provider === providers[0]) - Number(a.connection.provider === providers[0]));
  const selected = candidates[0];
  if (!selected) return undefined;
  const equivalent = candidates.filter(item => item.rank === selected.rank && (item.connection.provider === providers[0]) === (selected.connection.provider === providers[0]));
  if (equivalent.length > 1) return { blocked: 'Multiple verified DNS connections match. Select one exact connection scope.' };
  return { connection: selected.connection };
}

/** Resolve a DNS connection without deriving authority from the application's hosting provider. */
export async function resolveDnsConnection(input: {
  context: Pick<CommandContext, 'repos' | 'secretStore'>; zone: DnsZoneIdentity; scopeHints?: string[]; connectionScope?: string;
  dependencies?: DnsAuthenticationDependencies;
}): Promise<{ observer: DnsObserver; auth: EngineAuthentication; connectionId: string; connectionProvider: string } | { blocked: string }> {
  const selected = selectDnsConnection(input.context, input.zone.provider, input.scopeHints ?? [], input.connectionScope);
  if (!selected) return { blocked: `No verified ${DNS_CONNECTION_PROVIDERS[input.zone.provider][0]} connection matches this repository or selected DNS connection scope.` };
  if ('blocked' in selected) return selected;
  try {
    const values = input.context.secretStore.decryptObject<Record<string, unknown>>(selected.connection.credentialsEncrypted);
    const zone = input.zone;
    if (zone.provider === 'cloudflare' && values.accountId && values.accountId !== zone.scope.accountId)
      return { blocked: 'The saved Cloudflare connection belongs to another account.' };
    if (zone.provider === 'gcp' && values.projectId && values.projectId !== zone.scope.projectId)
      return { blocked: 'The saved Google connection belongs to another project.' };
    if (zone.provider === 'azure' && values.subscriptionId !== zone.scope.subscriptionId)
      return { blocked: 'The saved Azure connection belongs to another subscription.' };
    if (zone.provider === 'azure' && values.authMode === 'default') return { blocked: 'Azure DNS currently needs a saved service principal connection for both observation and the infrastructure engine. The default credential chain cannot yet authenticate both.' };
    const material = await dnsAuthentication(zone.provider, values, input.dependencies, input.context.repos.connections.onCredentialRejected(selected.connection));
    if (zone.provider === 'aws' && material.awsAccountId !== zone.scope.accountId) return { blocked: 'The authenticated AWS account differs from the selected DNS account.' };
    let observer: DnsObserver;
    if (zone.provider === 'cloudflare') {
      const active = getActiveCloudflareIntegration();
      if (!active?.dnsObservation) {
        return { blocked: missingCloudflarePluginMessage('Cloudflare DNS observation') };
      }
      const transport = active.dnsObservation;
      const token = material.token!;
      const fetchImpl = input.dependencies?.fetch;
      observer = {
        observeZone: () => transport.observeZone(zone, token, fetchImpl),
        observeRecordSets: (name, type) => transport.observeRecordSets(zone, token, name, type, fetchImpl),
      };
    } else if (zone.provider === 'aws') {
      observer = new AwsDnsObserver(zone, material.route53!, material.awsAccountId!);
    } else {
      observer = new HttpDnsObserver(zone, material.token!, input.dependencies?.fetch);
    }
    return { observer, auth: material.auth, connectionId: selected.connection.id, connectionProvider: selected.connection.provider };
  } catch (error) { return { blocked: RejectedCloudCredential.reason(error, 'The selected DNS connection could not authenticate. Reconnect this DNS provider and retry; no DNS records were changed.') }; }
}

/** Safe coherence evidence; credential values and unrelated zone data never enter the digest. */
export function dnsZoneFingerprint(zone: DnsZoneObservation): string {
  return createHash('sha256').update(JSON.stringify({ provider: zone.identity.provider, zoneId: zone.identity.zoneId,
    zoneName: zone.identity.zoneName.toLowerCase().replace(/\.$/, ''), scope: zone.identity.scope,
    providerNativeId: zone.providerNativeId, etag: zone.etag, visibility: zone.visibility, dnssec: zone.dnssec,
    nameservers: [...zone.nameservers].map(item => item.toLowerCase().replace(/\.$/, '')).sort() })).digest('hex');
}
