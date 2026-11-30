import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { hasCreateAttempt, startCreateAttempt } from '../create-attempt.js';

it('keeps uncertain creates blocked across restarts and releases a create the engine never started', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hv-uncertain-key-'));
  const address = 'aws_kms_key.state';
  try {
    const settle = startCreateAttempt(root, address, 'original');
    expect(() => startCreateAttempt(root, address, 'concurrent')).toThrow();
    const result = { exitCode: 1, interrupted: undefined, stderr: '', stdout: '{"type":"version"}\n{"type":"diagnostic"}' };
    settle({ ...result, truncated: true }, 'not_started');
    expect(hasCreateAttempt(root, address)).toBe(true);
    settle(result, 'unknown');
    expect(hasCreateAttempt(root, address)).toBe(true);
    settle(result, 'not_started');
    expect(hasCreateAttempt(root, address)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
