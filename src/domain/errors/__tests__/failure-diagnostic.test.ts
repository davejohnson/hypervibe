import { describe, expect, it } from 'vitest';
import {
  boundDiagnosticSummary,
  classifyHttpFailure,
  extractNetworkCauseCode,
  failureDiagnostic,
  FailureDiagnosticError,
  isValidFailureAddress,
  parseFailureDiagnostic,
  parseRetryAfterSeconds,
  sanitizeProviderCode,
} from '../failure-diagnostic.js';

describe('failure-diagnostic domain contract', () => {
  it('validates strict bounded FailureDiagnostic payloads and strips undefined optional keys', () => {
    const parsed = failureDiagnostic({
      category: 'drift',
      provider: 'opentofu',
      operation: 'apply',
      stage: 'plan inspection',
      httpStatus: undefined,
      exitCode: 1,
      addresses: [
        { address: 'google_cloud_run_v2_service.web', operation: 'update', reason: 'unapproved' },
        { address: 'module.net.aws_subnet.pub[0]', reason: 'missing' },
        { address: 'google_project_iam_member.roles["sa"]', reason: 'failed' },
      ],
      summary: 'Saved plan differs from approved changes.',
    });

    expect(parsed).toEqual({
      category: 'drift',
      provider: 'opentofu',
      operation: 'apply',
      stage: 'plan inspection',
      exitCode: 1,
      addresses: [
        { address: 'google_cloud_run_v2_service.web', operation: 'update', reason: 'unapproved' },
        { address: 'module.net.aws_subnet.pub[0]', reason: 'missing' },
        { address: 'google_project_iam_member.roles["sa"]', reason: 'failed' },
      ],
      summary: 'Saved plan differs from approved changes.',
    });
    expect('httpStatus' in parsed).toBe(false);
  });

  it('rejects unknown fields, raw prose provider codes, unsafe addresses, and unbounded arrays', () => {
    expect(() => parseFailureDiagnostic({
      category: 'execution',
      provider: 'gcp',
      operation: 'apply',
      rawError: 'leaked',
    })).toThrow();

    expect(() => parseFailureDiagnostic({
      category: 'execution',
      provider: 'gcp',
      operation: 'apply',
      providerCode: 'freeform prose with spaces',
    })).toThrow();

    expect(isValidFailureAddress('google_cloud_run_v2_service.web')).toBe(true);
    expect(isValidFailureAddress('google_cloud_run_v2_service.${var.secret}')).toBe(false);
    expect(isValidFailureAddress('not a resource address with spaces')).toBe(false);

    expect(() => parseFailureDiagnostic({
      category: 'execution',
      provider: 'opentofu',
      operation: 'apply',
      addresses: Array.from({ length: 51 }, (_, i) => ({ address: `null_resource.r${i}` })),
    })).toThrow();

    expect(() => parseFailureDiagnostic({
      category: 'execution',
      provider: 'opentofu',
      operation: 'apply',
      summary: 'x'.repeat(301),
    })).toThrow();
  });

  it('extracts only allowlisted network cause codes from nested causes without retaining raw errors', () => {
    const nested = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }),
    });
    expect(extractNetworkCauseCode(nested)).toBe('ECONNRESET');

    const ssl = Object.assign(new Error('tls'), { cause: { code: 'ERR_SSL_WRONG_VERSION_NUMBER' } });
    expect(extractNetworkCauseCode(ssl)).toBe('ERR_SSL');

    const unknown = Object.assign(new Error('boom'), { code: 'SECRET_TOKEN_LEAK' });
    expect(extractNetworkCauseCode(unknown)).toBeUndefined();

    const abort = new Error('aborted');
    abort.name = 'AbortError';
    expect(extractNetworkCauseCode(abort)).toBe('ABORT_ERR');
  });

  it('classifies HTTP status codes and parses bounded Retry-After values', () => {
    expect(classifyHttpFailure(401)).toBe('authorization');
    expect(classifyHttpFailure(403)).toBe('authorization');
    expect(classifyHttpFailure(404)).toBe('not_found');
    expect(classifyHttpFailure(429)).toBe('rate_limit');
    expect(classifyHttpFailure(408)).toBe('timeout');
    expect(classifyHttpFailure(504)).toBe('timeout');
    expect(classifyHttpFailure(503)).toBe('execution');

    expect(parseRetryAfterSeconds('45')).toBe(45);
    expect(parseRetryAfterSeconds('999999')).toBe(86400);
    const now = Date.parse('2026-12-28T12:00:00Z');
    expect(parseRetryAfterSeconds('Mon, 28 Dec 2026 12:01:30 GMT', now)).toBe(90);
    expect(parseRetryAfterSeconds('invalid')).toBeUndefined();
  });

  it('sanitizes provider codes, bounds summaries, and constructs FailureDiagnosticError cleanly', () => {
    expect(sanitizeProviderCode('constraints/iam.allowedPolicyMemberDomains')).toBe('constraints/iam.allowedPolicyMemberDomains');
    expect(sanitizeProviderCode('not a code!')).toBeUndefined();
    expect(boundDiagnosticSummary('  hello\n  world  ')).toBe('hello world');
    expect(boundDiagnosticSummary('a'.repeat(350))?.length).toBe(300);

    const err = new FailureDiagnosticError({
      category: 'timeout',
      provider: 'opentofu',
      operation: 'plan',
      stage: 'plan',
      interrupted: 'timeout',
    }, 'OpenTofu plan timed out.');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('FailureDiagnosticError');
    expect(err.diagnostic.category).toBe('timeout');
  });
});
