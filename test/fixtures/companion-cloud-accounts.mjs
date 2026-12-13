#!/usr/bin/env node
import { STSClient } from '@aws-sdk/client-sts';
import { DefaultAzureCredential } from '@azure/identity';
import { GoogleAuth } from 'google-auth-library';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';

// Never run this fixture against a project or the shared connection store.
if (process.cwd() !== '/' || dirname(realpathSync(process.env.HYPERVIBE_DATA_DIR)) !== realpathSync(tmpdir())) {
  throw new Error('Expected a temporary data directory and no project.');
}
globalThis.fetch = async () => { throw new Error('Offline companion contract test'); };
STSClient.prototype.send = async () => ({ Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/alex' });
DefaultAzureCredential.prototype.getToken = async () => {
  const claims = Buffer.from(JSON.stringify({ upn: 'alex@example.org' })).toString('base64url');
  return { token: `header.${claims}.signature` };
};
GoogleAuth.prototype.getClient = async () => ({ getAccessToken: async () => ({ token: 'synthetic-token' }) });
GoogleAuth.prototype.getCredentials = async () => ({ client_email: 'ci@example.iam.gserviceaccount.com' });

await import('../../dist/mcp.js');
