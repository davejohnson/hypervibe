import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { signInToAws } from '../aws-sign-in.js';
import { signInToAzure } from '../azure-sign-in.js';

describe('browser sign-in when the callback port is unavailable', () => {
  it.each([
    ['AWS', (openBrowser: () => void) => signInToAws({ region: 'us-east-1', openBrowser })],
    ['Azure', (openBrowser: () => void) => signInToAzure({ openBrowser })],
  ] as const)('returns a recoverable %s sign-in failure before opening the browser', async (_cloud, signIn) => {
    const occupied = net.createServer().listen(0, '127.0.0.1');
    await once(occupied, 'listening');
    const port = (occupied.address() as AddressInfo).port;
    const listen = http.Server.prototype.listen;
    const bind = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, ...args) {
      return Reflect.apply(listen, this, [port, ...args.slice(1)]);
    });
    onTestFinished(async () => {
      bind.mockRestore();
      await new Promise<void>(resolve => occupied.close(() => resolve()));
    });
    const openBrowser = vi.fn();
    expect(await signIn(openBrowser)).toEqual({ status: 'failed', message: expect.stringMatching(/local callback.*retry/i) });
    expect(openBrowser).not.toHaveBeenCalled();
  });
});
