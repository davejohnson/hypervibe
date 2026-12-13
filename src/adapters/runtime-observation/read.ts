import { providerObject as object } from '../providers/provider-response.js';

export { object };

/** Safe messages only. Provider response bodies and SDK exceptions can contain secrets. */
export class ReadGap extends Error {}
/** A smaller time interval may fit this limit. Access, invalid identities and malformed responses never qualify. */
export class ReadCapacity extends ReadGap {}

export function check(condition: unknown, message = 'The provider returned incomplete or inconsistent evidence.'): asserts condition {
  if (!condition) throw new ReadGap(message);
}

export async function pages(read: (token: string | undefined) => Promise<unknown>): Promise<void> {
  const seen = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < 20; page++) {
    const next = await read(token);
    if (next === undefined || next === null || next === '') return;
    check(typeof next === 'string' && next.length <= 8192 && !seen.has(next), 'The provider repeated or returned an invalid continuation token.');
    seen.add(next);
    token = next;
  }
  throw new ReadCapacity('The provider history exceeded the page limit.');
}

export async function readJson(url: string, token: string, body?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  check(response.ok, `Provider read returned HTTP ${response.status}.`);
  check(response.body, 'Provider read returned no response body.');
  const stream = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const part = await stream.read();
    if (part.done) break;
    bytes += part.value.length;
    if (bytes > 8 * 1024 * 1024) {
      await stream.cancel();
      throw new ReadCapacity('The provider response exceeded the size limit.');
    }
    chunks.push(part.value);
  }
  return object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}
