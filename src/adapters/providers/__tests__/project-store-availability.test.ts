import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, expect, it, vi } from 'vitest';
import { inspectGoogleStateApi, inspectGoogleStateNames } from '../gcp/tofu/gcp-project-state.js';
import { inspectAwsStateName } from '../aws/tofu/aws-project-state.js';
import { inspectAzureStateNames } from '../azure/tofu/azure-project-state.js';

const bucket = 'hv-state-' + 'a'.repeat(24);
const google = { provider: 'gcp' as const, bucket, project: 'fixture-project', region: 'us-central1' };
const number = '1234567890';
const azure = { provider: 'azure' as const, tenant: '11111111-1111-4111-8111-111111111111', subscription: '22222222-2222-4222-8222-222222222222',
  resourceGroup: 'hv-fixture', account: 'hvst' + 'a'.repeat(20), vault: 'hv-st-' + 'a'.repeat(18) };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('separates an explicitly disabled Google KMS API from missing permission or an answer about a different project', async () => {
  const service = 'projects/' + number + '/services/cloudkms.googleapis.com';
  const request = vi.fn<typeof fetch>(async () => Response.json({}));
  vi.stubGlobal('fetch', request);
  const probe = (body: object, status = 200) => {
    request.mockResolvedValueOnce(Response.json({ projectId: google.project, name: 'projects/' + number, state: 'ACTIVE' }));
    request.mockResolvedValueOnce(Response.json(body, { status }));
    return inspectGoogleStateApi(google, 'fixture-token');
  };
  await expect(probe({ name: service, state: 'DISABLED' })).resolves.toEqual({ projectNumber: number, kms: 'disabled' });
  await expect(probe({ name: service, state: 'ENABLED' })).resolves.toEqual({ projectNumber: number, kms: 'enabled' });
  await expect(probe({ name: service.replace(number, '999'), state: 'DISABLED' })).rejects.toThrow();
  await expect(probe({ error: { status: 'PERMISSION_DENIED' } }, 403)).rejects.toThrow();
});

it('needs typed Google absence for the bucket, KMS ring, deny policy and every page of tag keys', async () => {
  let missing = true, occupiedTag = false;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer token');
    if (url.pathname === '/v3/tagKeys') {
      if (!url.searchParams.has('pageToken')) return Response.json({ nextPageToken: 'next' });
      return Response.json(occupiedTag ? { tagKeys: [{ shortName: bucket, parent: 'projects/' + number }] } : {});
    }
    return Response.json(missing ? { error: { code: 404, status: 'NOT_FOUND' } } : {}, { status: 404 });
  }));
  const probe = () => inspectGoogleStateNames(google, 'token', number);
  expect(await probe()).toBe('absent');
  missing = false; expect(await probe()).toBe('unknown');
  occupiedTag = true; expect(await probe()).toBe('present');
});

it('requires the selected account and a named S3 absence response', async () => {
  const send = vi.spyOn(S3Client.prototype, 'send');
  const probe = () => inspectAwsStateName('123456789012', 'us-east-1', bucket, { accessKeyId: 'test', secretAccessKey: 'test' });
  for (const [name, httpStatusCode, expected] of [['NoSuchBucket',404,'absent'],['NoSuchBucket',503,'unknown'],['NoSuchTagSet',404,'present'],['AccessDenied',403,'unknown']]) {
    send.mockRejectedValueOnce({ name, $metadata: { httpStatusCode } });
    expect(await probe()).toBe(expected);
    expect(send.mock.calls.at(-1)?.[0].input).toMatchObject({ ExpectedBucketOwner: '123456789012', Bucket: bucket });
  }
});

it('requires both Azure resources absent in their ARM scope and both global names available', async () => {
  let unavailable = false, unreadable = false;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    expect(url).toContain('/subscriptions/' + azure.subscription + '/');
    if (init?.method === 'POST') {
      expect(url).toContain('/checkNameAvailability?');
      return Response.json({ nameAvailable: !unavailable });
    }
    expect(url).toContain('/resourceGroups/' + ('hv-state-' + azure.account.slice(4)) + '/');
    return unreadable ? Response.json({}, { status: 404 }) : Response.json({ error: { code: 'ResourceNotFound' } }, { status: 404 });
  });
  const probe = () => inspectAzureStateNames(azure, { fetchImpl, get: async () => 'token' } as never);
  expect(await probe()).toBe('absent');
  unavailable = true; expect(await probe()).toBe('unknown');
  unavailable = false; unreadable = true; expect(await probe()).toBe('unknown');
});
