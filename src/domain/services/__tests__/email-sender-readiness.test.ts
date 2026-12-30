import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Resolver } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import type { ObservedService, ObservedState } from '../../ports/observe.port.js';
import { environmentSpecSchema } from '../../spec/spec.schema.js';
import { planEmail } from '../email-plan.service.js';
import { inspectEmailSenderReadiness } from '../email-sender-readiness.service.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
  type SendGridPluginModule,
} from '../../../test/sendgrid-plugin-fixture.js';

const project = { id: 'sender-check', name: 'sender-check', defaultPlatform: 'railway', policies: {}, createdAt: new Date(), updatedAt: new Date() };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let sendgridPlugin: SendGridPluginModule;
afterEach(() => { unregisterSendGridPluginForTest(); vi.restoreAllMocks(); });
beforeEach(async () => {
  sendgridPlugin = await registerSendGridPluginForTest();
  vi.spyOn(Resolver.prototype, 'resolveTxt').mockRejectedValue(Object.assign(new Error('synthetic absence'), { code: 'ENODATA' }));
  vi.spyOn(Resolver.prototype, 'resolveCname').mockRejectedValue(Object.assign(new Error('synthetic absence'), { code: 'ENODATA' }));
});

// Reconstructed from Twilio's documented response shapes, not live recordings:
// https://www.twilio.com/docs/sendgrid/api-reference/sender-verification/get-all-verified-senders
// https://www.twilio.com/docs/sendgrid/api-reference/domain-authentication/list-all-authenticated-domains
// Domain semantics: https://www.twilio.com/docs/sendgrid/for-developers/sending-email/sender-identity
describe('SendGrid application sender readiness through the email planner', () => {
  it('checks both declarative addresses and accepts display-name env addresses', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('whitelabel')
      ? response([{ id: 1, domain: 'example.com', valid: true }]) : response({ results: [] }));
    const result = await inspectEmailSenderReadiness({ project, observed: null,
      runtimeValues: { SENDGRID_API_KEY: 'SG.synthetic-key', MAIL_FROM: 'Orders <orders@example.com>' },
      environmentSpec: environmentSpecSchema.parse({ hosting: { provider: 'railway' }, services: { web: {} },
        email: { enabled: true, sender: { address: 'orders@example.com', replyTo: 'help@example.com' } } }),
    });
    expect(result).toMatchObject({ status: 'verified', senders: [{ key: 'MAIL_FROM', status: 'verified' }, { key: 'email.sender.address', status: 'verified' }], replyTo: [{ key: 'email.sender.replyTo', status: 'verified' }] });
  });

  it('cannot certify an app with no declared From address', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const result = await planEmail({ project, environmentName: 'staging', environment: null, observed: null,
      environmentSpec: environmentSpecSchema.parse({ hosting: { provider: 'railway' }, services: { web: {} }, envVars: { SENDGRID_API_KEY: 'SG.synthetic-key' } }),
    });
    expect(result.senderReadiness?.status).toBe('unknown');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('requires Reply-To authorization even when From is authorized', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).includes('whitelabel')
      ? response([{ id: 1, domain: 'example.com', valid: true }]) : response({ results: [] }));
    const result = await planEmail({ project, environmentName: 'staging', environment: null, observed: null,
      environmentSpec: environmentSpecSchema.parse({ hosting: { provider: 'railway' }, services: { web: {} },
        envVars: { SENDGRID_API_KEY: 'SG.synthetic-key', EMAIL_FROM: 'orders@example.com', EMAIL_REPLY_TO: 'help@other.example' } }),
    });
    expect(result.senderReadiness).toMatchObject({ status: 'unverified', senders: [{ status: 'verified', method: 'domain' }], replyTo: [{ status: 'unverified' }] });
    expect(JSON.stringify(result)).not.toContain('help@other.example');
  });
  it('checks an env-configured sender even when managed email is disabled', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).includes('whitelabel')
      ? response([])
      : response({ results: [{ id: 1234, from_email: 'orders@example.com', verified: false }] }));
    const result = await planEmail({ project, environmentName: 'staging', environment: null, observed: null,
      environmentSpec: environmentSpecSchema.parse({ hosting: { provider: 'railway' }, services: { web: {} }, email: { enabled: false },
        envVars: { SENDGRID_API_KEY: 'SG.synthetic-key', TRANSACTIONAL_EMAIL_FROM: 'orders@example.com' } }),
    });
    expect(result).toMatchObject({ senderReadiness: { status: 'unverified', senders: [{ key: 'TRANSACTIONAL_EMAIL_FROM', status: 'unverified' }] } });
    expect(result.actions).toEqual([]);
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('SG.synthetic-key');
    expect(JSON.stringify(result)).not.toContain('orders@example.com');
  });
});

describe('SendGrid readiness credential identity', () => {
  const setupKey = 'SG.setup-only-key';
  const sendingKey = 'SG.app-sending-key';
  const digest = (key: string) => createHash('sha256').update(key).digest('hex');
  const spec = () => environmentSpecSchema.parse({
    hosting: { provider: 'railway' }, services: { web: {}, worker: { workloadKind: 'worker' } },
    email: { enabled: true, sender: { address: 'orders@example.com' } },
  });
  function observed(hashes: Array<string | undefined>): ObservedState {
    return { provider: 'railway', observedAt: new Date().toISOString(), projectExists: true,
      databases: [], partial: false, warnings: [],
      services: hashes.map((hash, index): ObservedService => ({
        name: index ? 'worker' : 'web', externalId: `service-${index}`, workloadKind: index ? 'worker' : 'web',
        customDomains: [], config: {}, status: 'running', envVarKeys: ['SENDGRID_API_KEY'],
        envVarHashes: hash ? { SENDGRID_API_KEY: hash } : {},
      })),
    };
  }
  beforeEach(() => {
    vi.spyOn(ConnectionRepository.prototype, 'findBestMatchFromHints').mockReturnValue({
      id: 'setup-connection', provider: 'sendgrid', scope: null, status: 'verified',
      credentialsEncrypted: getSecretStore().encryptObject({ apiKey: setupKey }),
      createdAt: new Date(), updatedAt: new Date(), lastVerifiedAt: new Date(),
    });
  });

  it.each([
    ['without observed runtime identity', null],
    ['with another application key', observed([digest(sendingKey)])],
    ['with a missing workload key hash', observed([digest(setupKey), undefined])],
  ])('does not infer setup-key identity from enabled email %s', async (_label, live) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('whitelabel')
      ? response([{ id: 1, domain: 'example.com', valid: true }]) : response({ results: [] }));

    const result = await inspectEmailSenderReadiness({ project, environmentSpec: spec(), observed: live });

    expect(result?.status).toBe('unknown');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses a verified connection only when every sending workload has its exact key hash', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('whitelabel')
      ? response([{ id: 1, domain: 'example.com', valid: true }]) : response({ results: [] }));

    const result = await inspectEmailSenderReadiness({ project, environmentSpec: spec(), observed: observed([digest(setupKey), digest(setupKey)]) });

    expect(result?.status).toBe('verified');
    expect(fetch.mock.calls.every(([, init]) => new Headers(init?.headers).get('Authorization') === `Bearer ${setupKey}`)).toBe(true);
  });

  it('keeps sender authorization unknown when the exact app key cannot read identities', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({}, 403));

    const result = await inspectEmailSenderReadiness({ project, environmentSpec: spec(), observed: null,
      runtimeValues: { SENDGRID_API_KEY: sendingKey } });

    expect(result?.status).toBe('unknown');
    expect(fetch).toHaveBeenCalled();
    expect(fetch.mock.calls.every(([, init]) => new Headers(init?.headers).get('Authorization') === `Bearer ${sendingKey}`)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(sendingKey);
    expect(JSON.stringify(result)).not.toContain(setupKey);
  });
});

describe('SendGrid sender authorization transport contract (reconstructed official examples)', () => {
  async function check(addresses: string[]) {
    const adapter = new sendgridPlugin.SendGridAdapter();
    adapter.connect({ apiKey: 'SG.synthetic-key' });
    return adapter.checkSenderIdentities(addresses);
  }

  it('does not inherit domain authentication into subdomains', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('whitelabel')
      ? response([{ id: 1, domain: 'example.com', valid: true }]) : response({ results: [] }));
    expect(await check(['orders@example.com', 'orders@mail.example.com'])).toEqual(['verified-domain', 'unverified']);
  });

  it('accepts an individually verified sender but not its Reply-To metadata', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('whitelabel')
      ? response([]) : response({ results: [{ id: 1234, from_email: 'orders@example.com', reply_to: 'help@example.com', verified: true }] }));
    expect(await check(['orders@example.com', 'help@example.com'])).toEqual(['verified-sender', 'unverified']);
  });

  it('accepts complete individual evidence when domain reads are forbidden', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('whitelabel')
      ? response({}, 403) : response({ results: [{ id: 1234, from_email: 'orders@example.com', verified: true }] }));
    expect(await check(['orders@example.com', 'other@example.com'])).toEqual(['verified-sender', 'unknown']);
  });

  it('preserves unknown for ambiguous matching identities', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('whitelabel')
      ? response([{ id: 1, domain: 'example.com', valid: true }, { id: 2, domain: 'example.com', valid: false }]) : response({ results: [] }));
    expect(await check(['orders@example.com'])).toEqual(['unknown']);
  });

  it.each([403, 500])('preserves unknown on provider error %s without echoing its body', async status => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({ errors: [{ message: 'SG.synthetic-key orders@example.com' }] }, status));
    expect(await check(['orders@example.com'])).toEqual(['unknown']);
  });

  it.each([{ id: 1234, from_email: 'orders@example.com' }, { id: 1234, from_email: 'orders@example.com', verified: null }])('does not turn incomplete evidence into absence: %j', async sender => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).includes('whitelabel') ? response([]) : response({ results: [sender] }));
    expect(await check(['orders@example.com'])).toEqual(['unknown']);
  });

  it('reads subsequent domain and sender pages using the documented cursors', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/domains')) return response(url.searchParams.get('offset') === '0'
        ? Array.from({ length: 100 }, (_, id) => ({ id, domain: `domain${id}.example`, valid: true }))
        : [{ id: 101, domain: 'example.com', valid: true }]);
      return response({ results: url.searchParams.has('lastSeenID')
        ? [{ id: 101, from_email: 'help@other.example', verified: true }]
        : Array.from({ length: 100 }, (_, id) => ({ id, from_email: `sender${id}@example.net`, verified: false })) });
    });
    expect(await check(['orders@example.com', 'help@other.example'])).toEqual(['verified-domain', 'verified-sender']);
    expect(fetch.mock.calls.map(([url]) => String(url))).toContain('https://api.sendgrid.com/v3/verified_senders?limit=100&lastSeenID=99');
  });

  it('keeps staging and production observations scoped to their own credential', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const authorized = new Headers(init?.headers).get('Authorization') === 'Bearer SG.production';
      return String(url).includes('whitelabel') ? response(authorized ? [{ id: 1, domain: 'example.com', valid: true }] : []) : response({ results: [] });
    });
    for (const [name, status] of [['production', 'verified'], ['staging', 'unverified']]) {
      const result = await planEmail({ project, environmentName: name, environment: null, observed: null,
        environmentSpec: environmentSpecSchema.parse({ hosting: { provider: 'railway' }, services: { web: {} }, envVars: { SENDGRID_API_KEY: `SG.${name}`, EMAIL_FROM: 'orders@example.com' } }),
      });
      expect(result.senderReadiness?.status).toBe(status);
    }
  });
});
