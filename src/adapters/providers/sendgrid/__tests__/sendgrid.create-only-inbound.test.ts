import { afterEach, expect, it, vi } from 'vitest';
import { SendGridAdapter } from '../sendgrid.adapter.js';

const host = 'test.staging.example.com';
const route = { hostname: host, url: 'https://web.a.run.app/mail', spam_check: true, send_raw: false };
function client(...responses: Response[]) {
  const adapter = new SendGridAdapter();
  adapter.connect({ apiKey: 'fixture' });
  const transport = vi.fn(async () => responses.shift()!);
  vi.stubGlobal('fetch', transport);
  return { adapter, transport };
}
afterEach(() => vi.unstubAllGlobals());
it('distinguishes exact authenticated absence, provider errors, and foreign hosts', async () => {
  const { adapter } = client(Response.json({}, { status: 404 }), Response.json({}, { status: 403 }), Response.json({ ...route, hostname: 'other.example.com' }));
  expect(await adapter.readInboundParseForCreation(host)).toBeNull();
  await expect(adapter.readInboundParseForCreation(host)).rejects.toThrow();
  await expect(adapter.readInboundParseForCreation(host)).rejects.toThrow();
});
it('only accepts the documented 201 from POST and the complete exact route as a creation receipt', async () => {
  const { adapter, transport } = client(Response.json(route, { status: 201 }), Response.json(route, { status: 200 }), Response.json({ ...route, url: 'https://other.example.com' }, { status: 201 }));
  await adapter.createTestInboundParseWebhook(host, route.url);
  for (let i = 0; i < 2; i++) await expect(adapter.createTestInboundParseWebhook(host, route.url)).rejects.toThrow();
  expect(transport).toHaveBeenCalledWith('https://api.sendgrid.com/v3/user/webhooks/parse/settings', expect.objectContaining({ method: 'POST', body: JSON.stringify(route), redirect: 'error' }));
});
