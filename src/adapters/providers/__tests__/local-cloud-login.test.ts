import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AzureCliCredential, ChainedTokenCredential } from '@azure/identity';
import { describe, expect, it, vi } from 'vitest';
import { readLocalCloudAccounts, readLocalCloudLogin, type LocalCloudLoginSources } from '../local-cloud-login.js';

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const azureToken = (claims: object) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

function sources(overrides: Partial<LocalCloudLoginSources> & { responses?: Record<string, Response> }): LocalCloudLoginSources & { requested: string[] } {
  const requested: string[] = [];
  const absent = async () => { throw new Error('no login'); };
  return {
    requested, googleLogin: absent, awsCaller: absent, azureToken: absent,
    fetch: async (url) => {
      requested.push(String(url));
      const response = overrides.responses?.[String(url)];
      if (!response) throw new Error(`unexpected request ${String(url)}`);
      return response;
    },
    ...overrides,
  };
}

const project = 'https://cloudresourcemanager.googleapis.com/v3/projects/hv-example-prod';
const userinfo = 'https://www.googleapis.com/oauth2/v2/userinfo';
const subscription = 'https://management.azure.com/subscriptions/11111111-2222-3333-4444-555555555555?api-version=2022-12-01';
const gcp = { provider: 'gcp', projectId: 'hv-example-prod' } as const;
const aws = { provider: 'aws', accountId: '123456789012', region: 'us-west-2' } as const;
const azure = { provider: 'azure', subscriptionId: '11111111-2222-3333-4444-555555555555' } as const;

describe('cloud accounts on this Mac', () => {
  it.each([
    ['Please run az login', 'not_signed_in'],
    ['Could not resolve login.microsoftonline.com', 'unknown'],
  ])('distinguishes the Azure SDK failure for %s', async (message, status) => {
    const bin = mkdtempSync(join(tmpdir(), 'hv-azure-login-'));
    try {
      writeFileSync(join(bin, 'az'), `#!/bin/sh\necho "${message}" >&2\nexit 1\n`, { mode: 0o700 });
      vi.stubEnv('PATH', bin);
      const chain = new ChainedTokenCredential(new AzureCliCredential());
      const result = await readLocalCloudAccounts(sources({
        azureToken: async () => (await chain.getToken('https://management.azure.com/.default')).token,
      }));
      expect(result.azure).toEqual({ status });
    } finally {
      vi.unstubAllEnvs();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('reports local identities without looking up a project, subscription or saved deployment', async () => {
    const from = sources({
      awsCaller: async () => ({ Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/Deploy/pat' }),
      azureToken: async () => azureToken({ preferred_username: 'pat@example.com' }),
      googleLogin: async () => ({ token: 'private-google-token' }),
      responses: { [userinfo]: json(200, { email: 'other@example.com', extra: 'private' }) },
    });
    expect(await readLocalCloudAccounts(from)).toEqual({
      aws: { status: 'signed_in', user: 'pat (session for Deploy)', accountId: '123456789012' },
      azure: { status: 'signed_in', user: 'pat@example.com' },
      gcp: { status: 'signed_in', user: 'other@example.com' },
    });
    expect(from.requested).toEqual([userinfo]);
  });

  it('keeps service identities visible if another cloud times out', async () => {
    const from = sources({
      awsCaller: () => new Promise(() => undefined),
      azureToken: async () => azureToken({ appid: 'example-app' }),
      googleLogin: async () => ({ token: 'private-google-token', serviceAccount: 'ci@example.iam.gserviceaccount.com' }),
    });
    expect(await readLocalCloudAccounts(from, 5)).toEqual({
      aws: { status: 'unknown' },
      azure: { status: 'signed_in', user: 'application example-app' },
      gcp: { status: 'signed_in', user: 'ci@example.iam.gserviceaccount.com' },
    });
    expect(from.requested).toEqual([]);
  });

  it('distinguishes missing credentials from failed checks and never returns tokens or raw errors', async () => {
    const from = sources({
      awsCaller: async () => { throw Object.assign(new Error('Could not load credentials from any providers'), { name: 'CredentialsProviderError' }); },
      azureToken: async () => { throw new Error('network failure with private-token'); },
      googleLogin: async () => ({ token: 'private-token' }),
      responses: { [userinfo]: json(200, { email: 'private-token@example.com' }) },
    });
    expect(await readLocalCloudAccounts(from)).toEqual({
      aws: { status: 'not_signed_in' }, azure: { status: 'unknown' }, gcp: { status: 'unknown' },
    });
  });
});

describe('the login on this machine for a plan\'s cloud', () => {
  it('names the Google user and the project when the login can open it', async () => {
    const login = await readLocalCloudLogin(gcp, sources({ googleLogin: async () => ({ token: 't' }),
      responses: { [userinfo]: json(200, { email: 'pat@example.com' }), [project]: json(200, { displayName: 'Example Prod' }) } }));
    expect(login).toEqual({ status: 'signed_in', user: 'pat@example.com', reachesTarget: true, targetName: 'Example Prod' });
  });

  it('names a Google service account login without asking Google who it is', async () => {
    const from = sources({ googleLogin: async () => ({ token: 't', serviceAccount: 'ci@other.iam.gserviceaccount.com' }),
      responses: { [project]: json(200, { displayName: 'Example Prod' }) } });
    expect(await readLocalCloudLogin(gcp, from)).toMatchObject({ user: 'ci@other.iam.gserviceaccount.com', reachesTarget: true });
    expect(from.requested).toEqual([project]);
  });

  it.each([403, 404])('reports a Google login that cannot open the project (HTTP %i)', async (status) => {
    const login = await readLocalCloudLogin(gcp, sources({ googleLogin: async () => ({ token: 't' }),
      responses: { [userinfo]: json(200, { email: 'pat@example.com' }), [project]: json(status) } }));
    expect(login).toEqual({ status: 'signed_in', user: 'pat@example.com', reachesTarget: false });
  });

  it('compares the AWS caller\'s account with the plan\'s account', async () => {
    const caller = (Account: string) => sources({ awsCaller: async () => ({ Account, Arn: `arn:aws:sts::${Account}:assumed-role/Admin/pat` }) });
    expect(await readLocalCloudLogin(aws, caller('123456789012'))).toEqual({ status: 'signed_in', user: 'assumed-role/Admin/pat', reachesTarget: true });
    expect(await readLocalCloudLogin(aws, caller('999999999999'))).toEqual({ status: 'signed_in', user: 'assumed-role/Admin/pat', reachesTarget: false });
  });

  it('names the Azure user and the subscription, or reports that the login cannot open it', async () => {
    const signedIn = (response: Response) => sources({ azureToken: async () => azureToken({ upn: 'pat@example.com' }), responses: { [subscription]: response } });
    expect(await readLocalCloudLogin(azure, signedIn(json(200, { displayName: 'Example Subscription' }))))
      .toEqual({ status: 'signed_in', user: 'pat@example.com', reachesTarget: true, targetName: 'Example Subscription' });
    expect(await readLocalCloudLogin(azure, signedIn(json(404)))).toEqual({ status: 'signed_in', user: 'pat@example.com', reachesTarget: false });
  });

  it.each([gcp, aws, azure])('reports no login for $provider when the machine has none', async (target) => {
    expect(await readLocalCloudLogin(target, sources({}))).toEqual({ status: 'not_signed_in' });
  });

  it('reports a failed check instead of a login it could not confirm', async () => {
    expect(await readLocalCloudLogin(gcp, sources({ googleLogin: async () => ({ token: 't' }),
      responses: { [userinfo]: json(200, { email: 'pat@example.com' }), [project]: json(500) } })))
      .toEqual({ status: 'unknown', reason: 'Google Cloud answered HTTP 500 when checking the target.' });
    expect(await readLocalCloudLogin(gcp, sources({ googleLogin: async () => ({ token: 't' }), responses: { [userinfo]: json(401), [project]: json(200) } })))
      .toEqual({ status: 'unknown', reason: 'Google did not name the signed-in account.' });
    expect(await readLocalCloudLogin(gcp, sources({ googleLogin: () => new Promise(() => undefined) }), 1))
      .toEqual({ status: 'unknown', reason: 'The sign-in check timed out.' });
  });
});
