import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OpenTofuEngine } from '../../engine/opentofu/engine.js';
import type { EngineAuthentication } from '../../../domain/ports/infrastructure-engine.port.js';

/** The pinned Google provider deletes by name. Keep its saved plan and restrict its OAuth access to
 * one reviewed Cloud Run DELETE with Google's etag precondition, plus reads of the returned operation. */
export async function withConditionalServiceDeletion<T>(
  target: { nativeName: string; etag: string; token: string },
  apply: (auth: EngineAuthentication) => Promise<T>,
): Promise<{ result: T; accepted: boolean; rejected: boolean; attempted: boolean }> {
  if (
    !/^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z]+-[a-z]+\d+\/services\/[a-z][a-z0-9-]{0,62}$/.test(
      target.nativeName,
    ) ||
    !target.etag ||
    target.etag.length > 512 ||
    !target.token
  )
    throw new Error('Invalid conditional deletion.');
  const bearer = randomBytes(32).toString('hex');
  const resourcePath = '/' + target.nativeName;
  const operations = resourcePath.slice(0, resourcePath.lastIndexOf('/services/')) + '/operations/';
  let operationPath = '',
    attempted = false,
    accepted = false,
    rejected = false;
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    const fail = (code: number) => {
      response
        .writeHead(code, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { code, message: 'The reviewed Cloud Run operation could not proceed.' } }));
    };
    try {
      const local = new URL(request.url ?? '', 'http://localhost');
      if (
        request.headers.authorization !== 'Bearer ' + bearer ||
        local.origin !== 'http://localhost' ||
        (local.search && local.search !== '?alt=json') ||
        request.headers['transfer-encoding'] ||
        Number(request.headers['content-length'] ?? 0) !== 0
      )
        return fail(403);
      const removing = request.method === 'DELETE' && local.pathname === resourcePath && !attempted;
      const polling = request.method === 'GET' && operationPath && local.pathname === operationPath;
      if (!removing && !polling) return fail(403);
      const upstream = new URL('/v2' + (removing ? resourcePath : operationPath), 'https://run.googleapis.com');
      if (removing) {
        attempted = true;
        upstream.searchParams.set('etag', target.etag);
      }
      const result = await fetch(upstream, {
        method: removing ? 'DELETE' : 'GET',
        headers: { Authorization: 'Bearer ' + target.token },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!result.ok) {
        if (removing && [400, 401, 403, 404, 409, 412].includes(result.status)) rejected = true;
        // Google provider treats an unqualified 404 as successful destruction. This request must succeed conditionally.
        return fail(result.status === 404 ? 409 : result.status);
      }
      const body = (await result.json()) as { name?: string; done?: boolean; error?: unknown };
      if (
        typeof body.name !== 'string' ||
        !('/' + body.name).startsWith(operations) ||
        !/^[a-zA-Z0-9_-]{1,200}$/.test(('/' + body.name).slice(operations.length)) ||
        (polling && operationPath !== '/' + body.name) ||
        body.error
      )
        return fail(502);
      operationPath = '/' + body.name;
      accepted = true;
      // No provider payload, headers, tokens or error text are relayed. The provider needs only the operation status.
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          name: body.name,
          done: body.done === true,
          ...(body.done === true ? { response: {} } : {}),
        }),
      );
    } catch {
      fail(502);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
    const auth = {
      env: {
        GOOGLE_OAUTH_ACCESS_TOKEN: bearer,
        GOOGLE_CLOUD_RUN_V2_CUSTOM_ENDPOINT: endpoint,
        GCE_METADATA_HOST: '127.0.0.1:1',
        NO_PROXY: '127.0.0.1',
      },
      redact: [bearer],
    };
    return { result: await apply(auth), accepted, rejected, attempted };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export async function observeReviewedCloudRunService(token: string, name: string, service?: string) {
  const response = await fetch('https://run.googleapis.com/v2/' + name, {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  const body = z
    .object({
      name: z.string().optional(),
      labels: z.record(z.string(), z.string()).optional(),
      uid: z.string().optional(),
      etag: z.string().min(1).max(512).optional(),
      deleteTime: z.string().optional(),
      error: z.object({ code: z.number(), status: z.string() }).optional(),
    })
    .parse(await response.json());
  if (response.status === 404 && body?.error?.code === 404 && body.error.status === 'NOT_FOUND') return 'absent';
  if (
    response.ok &&
    body?.name === name &&
    body.labels?.['managed-by'] === 'hypervibe' &&
    (!service || body.labels['hv-service'] === service) &&
    z.uuid().safeParse(body.uid).success &&
    body.etag &&
    !body.deleteTime
  )
    return { uid: String(body.uid), etag: body.etag };
  return 'unknown';
}

export async function confirmServiceAbsent(token: string, nativeName: string): Promise<boolean> {
  return (await observeReviewedCloudRunService(token, nativeName).catch(() => 'unknown')) === 'absent';
}

/** All apply calls in this project-manager request must stay inside the single reviewed deletion. */
export function restrictToServiceRemoval(
  engine: Pick<OpenTofuEngine, 'apply' | 'inspectState'>,
  target: { nativeName: string; etag: string; verifySavedPlan: (shown: unknown) => boolean },
  token: string,
): Pick<OpenTofuEngine, 'apply' | 'inspectState'> {
  return {
    inspectState: engine.inspectState.bind(engine),
    apply: async input => {
      const wire = await withConditionalServiceDeletion({ nativeName: target.nativeName, etag: target.etag, token }, auth =>
        engine.apply({ ...input, auth, verifySavedPlan: shown => target.verifySavedPlan(shown) === true &&
          (input.verifySavedPlan === undefined || input.verifySavedPlan(shown) === true) }));
      if (!wire.accepted && (!wire.attempted || wire.rejected)) return {
        outcomes: Object.fromEntries(input.approvedAddresses.map(address => [address, 'not_started' as const])),
        diagnostics: ['The reviewed conditional deletion did not take effect.'],
      };
      if (!wire.accepted || !await confirmServiceAbsent(token, target.nativeName)) return {
        outcomes: Object.fromEntries(input.approvedAddresses.map(address => [address, 'unknown' as const])),
        diagnostics: ['Google has not confirmed removal of the reviewed service. Preserve its identity.'],
      };
      return wire.result;
    },
  };
}
