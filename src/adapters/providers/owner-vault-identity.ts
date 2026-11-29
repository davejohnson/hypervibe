import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import type { AccessToken } from '@azure/core-auth';
import type { EngineAuthentication } from '../../domain/ports/infrastructure-engine.port.js';
import type { OwnerScope } from '../../domain/plan/owner-state.contract.js';
import type { AwsEngineCredentials } from './aws/aws-engine.adapter.js';
import { ARM_SCOPE, azureTokenFor, type AzureSignInSession } from './azure/azure-entra.client.js';

export type OwnerAuthority = { scope: OwnerScope; auth: EngineAuthentication; principal: string; principalId: string;
  runtimePrincipal?: string; googleToken?: string; azureCredential?: { getToken(scope: string | string[]): Promise<AccessToken> } };
export function awsOwnerAccess(auth: EngineAuthentication) {
  const env = auth.env;
  return { credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY!, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) } };
}

export async function googleOwnerIdentity(scope: OwnerScope, token: string): Promise<OwnerAuthority> {
      const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        redirect: 'error', headers: { Authorization: 'Bearer ' + token },
      });
      if (!response.ok) throw new Error();
      const identity = await response.json() as { sub?: string; email?: string; email_verified?: boolean };
      if (identity.email_verified !== true || !identity.email || !/^[a-z0-9._%+-]+@[a-z0-9.-]+$/i.test(identity.email)
        || /(?:^|\.)gserviceaccount\.com$/i.test(identity.email.split('@')[1]!) || !/^\d+$/.test(identity.sub ?? '')) throw new Error();
      return { scope, principal: identity.email, principalId: identity.sub!, googleToken: token,
        auth: { env: { GOOGLE_PROJECT: scope.account, GOOGLE_OAUTH_ACCESS_TOKEN: token }, redact: [token] } };

}

export async function awsOwnerIdentity(scope: OwnerScope, region: string, connection: AwsEngineCredentials): Promise<OwnerAuthority> {
      if (connection.accountId !== scope.account) throw new Error();
      const principal = 'arn:aws:iam::' + scope.account + ':user/hypervibe/hypervibe-local';
      const auth = { env: { AWS_ACCESS_KEY_ID: connection.accessKeyId, AWS_SECRET_ACCESS_KEY: connection.secretAccessKey, AWS_REGION: region },
        redact: [connection.secretAccessKey] };
      const sts = new STSClient({ region: region, ...awsOwnerAccess(auth) });
      try {
        const caller = await sts.send(new GetCallerIdentityCommand({}));
        if (caller.Account !== scope.account || caller.Arn !== principal || !/^AIDA[A-Z0-9]{12,64}$/.test(caller.UserId ?? '')) throw new Error();
        return { scope, auth, principal, principalId: caller.UserId! };
      } finally { sts.destroy(); }

}

export async function azureOwnerIdentity(scope: OwnerScope, tenant: string, session: AzureSignInSession): Promise<OwnerAuthority> {
    const credential = { async getToken(request: string | string[]) {
      const audience = Array.isArray(request) ? request.length === 1 && request[0] : request;
      if (!audience || !['https://management.azure.com/.default', 'https://vault.azure.net/.default', 'https://storage.azure.com/.default'].includes(audience)) throw new Error();
      const token = await azureTokenFor(session, { tenantId: tenant, scope: audience === 'https://management.azure.com/.default' ? ARM_SCOPE : audience });
      const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
      if (claims.tid !== tenant || !claims.scp || !Number.isSafeInteger(claims.exp) || Date.now() >= claims.exp * 1000 || !claims.oid) throw new Error();
      return { token, expiresOnTimestamp: claims.exp * 1000 };
    } };
    const token = await credential.getToken('https://management.azure.com/.default');
    const claims = JSON.parse(Buffer.from(token.token.split('.')[1]!, 'base64url').toString('utf8'));
    const resource = '/subscriptions/' + scope.account;
    const res = await fetch('https://management.azure.com' + resource + '?api-version=2022-12-01', { redirect: 'error', headers: { Authorization: 'Bearer ' + token.token } });
    if (!res.ok || (await res.json() as { id?: string }).id?.toLowerCase() !== resource.toLowerCase() || claims.tid !== tenant ||
      !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(claims.oid)) throw new Error();
    return { scope, auth: { env: { ARM_USE_CLI: 'false', ARM_USE_MSI: 'false' }, redact: [] },
      principal: claims.oid, principalId: claims.oid, azureCredential: credential };
}
