import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { googleIapOperator } from '../../adapters/providers/gcp/gcp-iap-operator.js';
import { projectManagerHandler } from '../project-manager.js';
import type { executeProjectServiceRemovalV1 } from '../../application/hosted/project-service-removal.js';

const config = { project: 'example', environment: 'prod', repository: 'org/example', cloudProjectId: 'project-id',
  region: 'us-central1', hostServiceAccountEmail: 'manager@project-id.iam.gserviceaccount.com',
  runtimeServiceAccountEmail: 'runtime@project-id.iam.gserviceaccount.com', checkoutDirectory: '/private/project/source', dataDirectory: '/private/project/state',
  origin: 'https://manage.example.test', audience: '/projects/123/global/backendServices/456' };
const principal = 'accounts.google.com:1001';
const other = 'accounts.google.com:1002';
const revision = 'a'.repeat(40);
const planId = randomUUID();
const resource = 'projects/project-id/locations/us-central1/services/old';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });

function token(subject: string, overrides: Record<string, unknown> = {}, key = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const message = encode({ alg: 'ES256', kid: 'test-key' }) + '.' + encode({ aud: config.audience, iss: 'https://cloud.google.com/iap',
    sub: subject, email: 'member@example.test', iat: now - 1, exp: now + 555, ...overrides });
  return message + '.' + sign('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}

let server: Server;
let address: string;
const execute = vi.fn<typeof executeProjectServiceRemovalV1>();
beforeEach(async () => {
  const pem = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  vi.spyOn(OAuth2Client.prototype, 'getIapPublicKeysAsync').mockResolvedValue({ pubkeys: { 'test-key': pem } } as never);
  execute.mockReset();
  execute.mockImplementation(async (_scope, request) => request.operation === 'apply'
    ? { status: 'removed', planId, service: 'old', nativeName: resource }
    : { status: 'review', planId, sourceRevision: revision, actions: [{ id: 'service:old', type: 'destroy', service: 'old', nativeName: resource, nativeUid: 'original' }], confirmActions: ['service:old'] });
  server = createServer(projectManagerHandler(config, googleIapOperator, execute));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  address = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.restoreAllMocks();
});

const get = (assertion: string) => fetch(address + '/?service=old&revision=' + revision, { headers: { 'x-goog-iap-jwt-assertion': assertion } });
const post = (subject: string, fields: URLSearchParams, origin = config.origin) => fetch(address, { method: 'POST', body: fields,
  headers: { origin, 'x-goog-iap-jwt-assertion': token(subject) } });
const fields = (page: string) => new URLSearchParams([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m): [string, string] => [m[1]!, m[2]!]));

it('opens a preview and binds the approved item to the signed-in teammate and exact commit', async () => {
  const form = fields(await (await get(token(principal))).text());
  expect(execute).not.toHaveBeenCalled();
  form.set('service', 'old'); form.set('sourceRevision', revision);
  expect((await post(principal, form, 'https://elsewhere.example')).status).toBe(403);
  const injected = new URLSearchParams(form); injected.set('dataDirectory', '/someone-else');
  expect((await post(principal, injected)).status).toBe(400);
  expect(execute).not.toHaveBeenCalled();
  const review = await (await post(principal, form)).text();
  expect(review).toContain(resource); expect(review).toContain('original'); expect(review).toContain(revision);
  const approval = fields(review);
  expect((await get(token(other))).status).toBe(200);
  expect((await post(other, approval)).status).toBe(403);
  const changed = new URLSearchParams(approval); changed.set('service', 'sibling');
  expect((await post(principal, changed)).status).toBe(403);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await (await post(principal, approval)).text()).toContain('Service removed');
  expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ actorSubject: principal, cloudProjectId: 'project-id' }),
    { operation: 'apply', service: 'old', sourceRevision: revision, planId, confirmActions: ['service:old'] });
});

it('requires a current Google-signed human assertion for this enrolled backend', async () => {
  const wrongKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  for (const assertion of ['', token(principal, {}, wrongKey), token(principal, { aud: '/projects/123/global/backendServices/789' }),
    token(principal, { iss: 'https://accounts.google.com' }), token(principal, { exp: 1 }), token(principal, { email: 'agent@example.iam.gserviceaccount.com' })]) {
    const response = await get(assertion);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('type="hidden"');
  }
  expect(execute).not.toHaveBeenCalled();
});
