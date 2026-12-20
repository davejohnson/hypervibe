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
  it('decodes HTML numeric/named entities including &#x3D; and preserves quoted href tokens', () => {
    const html = '<p><a href="https://staging.example.com/verify?token&#x3D;abc.&amp;next&#x3D;/app">Verify</a></p>';
    const text = 'Help: https://staging.example.com/help.';
    expect(extractEmailLinks(text, html)).toEqual([
      'https://staging.example.com/verify?token=abc.&next=/app',
      'https://staging.example.com/help',
    ]);
  });

  it('verifies credentials with namespace from scope and returns address pattern', async () => {
    const fetchMock = vi.fn(async (_url: string) => jsonResponse({ result: 'success', count: 0, emails: [] }));
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-secret-key-123' });

    const res = await adapter.verify('abc12');
    expect(res).toEqual({
      success: true,
      details: {
        namespace: 'abc12',
        addressPattern: 'abc12.<tag>@inbox.testmail.app',
        messageCount: 0,
      },
    });
    const calledUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(calledUrl.origin + calledUrl.pathname).toBe('https://api.testmail.app/api/json');
    expect(calledUrl.searchParams.get('apikey')).toBe('tm-secret-key-123');
    expect(calledUrl.searchParams.get('namespace')).toBe('abc12');
    expect(calledUrl.searchParams.get('limit')).toBe('1');
  });

  it('rejects conflicting credentials.namespace and connection scope', async () => {
    const fetchMock = vi.fn();
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-key', namespace: 'beta' });

    const res = await adapter.verify('alpha');
    expect(res.success).toBe(false);
    expect(res.error).toContain('does not match connection scope');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redacts apiKey from failed verification errors and all returned message metadata', async () => {
    const failFetch = vi.fn(async () => jsonResponse({
      result: 'fail',
      message: 'Unauthorized apikey tm-secret-key-999 for namespace abc12',
    }));
    const failAdapter = new TestmailAdapter(failFetch as unknown as typeof fetch);
    failAdapter.connect({ apiKey: 'tm-secret-key-999', namespace: 'abc12' });

    const verifyRes = await failAdapter.verify();
    expect(verifyRes.success).toBe(false);
    expect(verifyRes.error).not.toContain('tm-secret-key-999');
    expect(verifyRes.error).toContain('[redacted]');

    const leakKey = 'tm-leak-secret-777';
    const metaFetch = vi.fn(async () => jsonResponse({
      result: 'success',
      count: 1,
      emails: [{
        id: `id-${leakKey}`,
        timestamp: 1_766_100_000_000,
        subject: 'Subj',
        from: 'App <noreply@example.test>',
        to: 'abc12.tag1@inbox.testmail.app',
        tag: `tag-${leakKey}`,
        text: 'Body',
        attachments: [{ filename: `file-${leakKey}.txt`, contentType: `text/${leakKey}`, size: 12 }],
      }],
    }));
    const metaAdapter = new TestmailAdapter(metaFetch as unknown as typeof fetch);
    metaAdapter.connect({ apiKey: leakKey, namespace: 'abc12' });
    const readRes = await metaAdapter.readEmails();
    expect(JSON.stringify(readRes)).not.toContain(leakKey);
    expect(readRes.messages[0]!.attachments[0]!.filename).toBe('file-[redacted].txt');
  });

  it('rejects incomplete or inconsistent Testmail success payloads', async () => {
    const missingEmails = vi.fn(async () => jsonResponse({ result: 'success', count: 1 }));
    const a1 = new TestmailAdapter(missingEmails as unknown as typeof fetch);
    a1.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    await expect(a1.readEmails()).rejects.toMatchObject({ category: 'invalid_response' });

    const countMismatch = vi.fn(async () => jsonResponse({ result: 'success', count: 2, emails: [] }));
    const a2 = new TestmailAdapter(countMismatch as unknown as typeof fetch);
    a2.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    await expect(a2.readEmails()).rejects.toMatchObject({ category: 'invalid_response' });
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
          html: '<a href="https://staging.example.com/reset?code&#x3D;777&amp;src=email">Reset</a>',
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

  it('confirms reachability after livequery timeout and fails when transport stays unreachable', async () => {
    const timeoutErr = () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      return err;
    };

    // Case 1: livequery times out, follow-up ordinary read confirms 0 messages
    const reachableFetch = vi.fn()
      .mockRejectedValueOnce(timeoutErr())
      .mockResolvedValueOnce(jsonResponse({ result: 'success', count: 0, emails: [] }));
    const a1 = new TestmailAdapter(reachableFetch as unknown as typeof fetch);
    a1.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    const res = await a1.readEmails({ tag: 'signup-1', waitSeconds: 10 });
    expect(res).toEqual({
      namespace: 'abc12',
      addressPattern: 'abc12.<tag>@inbox.testmail.app',
      testAddress: 'abc12.signup-1@inbox.testmail.app',
      count: 0,
      messages: [],
    });
    expect(reachableFetch).toHaveBeenCalledTimes(2);
    expect(new URL(String(reachableFetch.mock.calls[1]?.[0])).searchParams.has('livequery')).toBe(false);

    // Case 2: both livequery and follow-up read time out -> throws timeout error (never claims empty inbox)
    const unreachableFetch = vi.fn()
      .mockRejectedValueOnce(timeoutErr())
      .mockRejectedValueOnce(timeoutErr());
    const a2 = new TestmailAdapter(unreachableFetch as unknown as typeof fetch);
    a2.connect({ apiKey: 'tm-key', namespace: 'abc12' });
    await expect(a2.readEmails({ tag: 'signup-1', waitSeconds: 10 })).rejects.toMatchObject({ category: 'timeout' });
  });

  it('rejects blank or invalid tags before making any network call', async () => {
    const fetchMock = vi.fn();
    const adapter = new TestmailAdapter(fetchMock as unknown as typeof fetch);
    adapter.connect({ apiKey: 'tm-key', namespace: 'abc12' });

    await expect(adapter.readEmails({ tag: '   ' })).rejects.toThrow(TestmailApiError);
    await expect(adapter.readEmails({ tag: 'bad tag with spaces!' })).rejects.toThrow(TestmailApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
