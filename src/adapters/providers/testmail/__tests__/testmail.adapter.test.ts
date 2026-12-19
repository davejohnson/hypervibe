import { describe, expect, it, vi } from 'vitest';
import {
  extractEmailLinks,
  TestmailAdapter,
  TestmailApiError,
} from '../testmail.adapter.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('TestmailAdapter', () => {
  it('extracts deduplicated verification links from HTML hrefs and plain text', () => {
    const html = '<p>Confirm: <a href="https://staging.example.com/verify?token=abc&amp;next=/app">Verify</a></p>';
    const text = 'Or paste https://staging.example.com/verify?token=abc&next=/app. Help: https://staging.example.com/help.';
    expect(extractEmailLinks(text, html)).toEqual([
      'https://staging.example.com/verify?token=abc&next=/app',
      'https://staging.example.com/help',
    ]);
  });

  it('verifies credentials with namespace from scope and returns address pattern', async () => {
    const fetchMock = vi.fn(async (_url: string) => jsonResponse({ result: 'success', count: 2, emails: [] }));
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-secret-key-123' });

    const res = await adapter.verify('abc12');
    expect(res).toEqual({
      success: true,
      details: {
        namespace: 'abc12',
        addressPattern: 'abc12.<tag>@inbox.testmail.app',
        messageCount: 2,
      },
    });
    const calledUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(calledUrl.origin + calledUrl.pathname).toBe('https://api.testmail.app/api/json');
    expect(calledUrl.searchParams.get('apikey')).toBe('tm-secret-key-123');
    expect(calledUrl.searchParams.get('namespace')).toBe('abc12');
    expect(calledUrl.searchParams.get('limit')).toBe('1');
  });

  it('redacts apiKey from failed verification errors', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      result: 'fail',
      message: 'Unauthorized apikey tm-secret-key-999 for namespace abc12',
    }));
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-secret-key-999', namespace: 'abc12' });

    const res = await adapter.verify();
    expect(res.success).toBe(false);
    expect(res.error).not.toContain('tm-secret-key-999');
    expect(res.error).toContain('[redacted]');
  });

  it('queries with tag, sinceMs, and livequery=true and returns bounded messages with extracted links', async () => {
    const longBody = 'Reset link: https://staging.example.com/reset?code=777\n' + 'x'.repeat(5_000);
    const fetchMock = vi.fn(async (_url: string) => jsonResponse({
      result: 'success',
      count: 1,
      emails: [
        {
          id: 'email-1',
          timestamp: 1_766_100_000_000,
          subject: 'Reset your password',
          from: 'App <no-reply@staging.example.com>',
          to: 'abc12.reset-42@inbox.testmail.app',
          text: longBody,
          html: '<a href="https://staging.example.com/reset?code=777&amp;src=email">Reset</a>',
          attachments: [{ filename: 'receipt.pdf', contentType: 'application/pdf', size: 1024 }],
        },
      ],
    }));
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-secret-key-abc', namespace: 'abc12' });

    const result = await adapter.readEmails({
      tag: 'reset-42',
      sinceMs: 1_766_099_000_000,
      limit: 5,
      waitSeconds: 30,
    });
    const calledUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(calledUrl.searchParams.get('tag')).toBe('reset-42');
    expect(calledUrl.searchParams.get('timestamp_from')).toBe('1766099000000');
    expect(calledUrl.searchParams.get('livequery')).toBe('true');

    expect(result.testAddress).toBe('abc12.reset-42@inbox.testmail.app');
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({
      id: 'email-1',
      subject: 'Reset your password',
      tag: 'reset-42',
      textTruncated: true,
      links: [
        'https://staging.example.com/reset?code=777&src=email',
        'https://staging.example.com/reset?code=777',
      ],
      attachments: [{ filename: 'receipt.pdf', contentType: 'application/pdf', size: 1024 }],
    });
    expect(result.messages[0]!.text.length).toBe(4_000);
  });

  it('returns empty messages when livequery times out without throwing', async () => {
    const fetchMock = vi.fn(async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-key', namespace: 'abc12' });

    const result = await adapter.readEmails({ tag: 'signup-1', waitSeconds: 10 });
    expect(result).toEqual({
      namespace: 'abc12',
      addressPattern: 'abc12.<tag>@inbox.testmail.app',
      testAddress: 'abc12.signup-1@inbox.testmail.app',
      count: 0,
      messages: [],
    });
  });

  it('rejects invalid tags before making any network call', async () => {
    const fetchMock = vi.fn();
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-key', namespace: 'abc12' });

    await expect(adapter.readEmails({ tag: 'bad tag with spaces!' })).rejects.toThrow(TestmailApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
