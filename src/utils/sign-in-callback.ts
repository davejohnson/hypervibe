import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const SIGN_IN_CALLBACK_UNAVAILABLE =
  'Hypervibe could not open the local callback for browser sign-in. Check that Hypervibe can listen on 127.0.0.1 and retry.';

export async function listenForSignInCallback(server: Server): Promise<number | undefined> {
  const listening = once(server, 'listening');
  try {
    server.listen(0, '127.0.0.1');
    await listening;
    return (server.address() as AddressInfo).port;
  } catch {
    return undefined;
  }
}
