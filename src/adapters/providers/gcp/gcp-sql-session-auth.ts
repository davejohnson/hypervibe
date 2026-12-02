import { GoogleAuth } from '@google-cloud/cloud-sql-connector';
import { OAuth2Client } from 'google-auth-library';

/** Pin the operator's exchanged identity even when the owner connection has no exportable private key. */
export function cloudSqlSessionAuth(serviceAccount: Record<string, unknown>, token?: string) {
  const auth = new GoogleAuth({ credentials: serviceAccount as never, scopes: ['https://www.googleapis.com/auth/sqlservice.admin'] });
  if (token) {
    const client = new OAuth2Client();
    client.setCredentials({ access_token: token });
    // The connector pins an earlier library major with the same OAuth2 request and access-token interface.
    auth.cachedCredential = client as unknown as NonNullable<typeof auth.cachedCredential>;
  }
  return auth;
}
