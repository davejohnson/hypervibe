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

it('releases only Google’s explicit create-permission rejection for this key and retains uncertain attempts', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hv-google-denied-'));
  const address = 'google_recaptcha_enterprise_key.website';
  const permission = 'recaptchaenterprise.keys.create';
  const denied = { '@type':'type.googleapis.com/google.rpc.ErrorInfo', domain:'googleapis.com',
    reason:'IAM_PERMISSION_DENIED', metadata:{permission} };
  const summary = (info: unknown) => `Error creating Key: googleapi: Error 403: Permission '${permission}' denied on resource 'projects/fixture'.\nDetails:\n` + JSON.stringify([info]);
  const result = (address: string, summary: string) => ({ exitCode:1, interrupted:undefined, stderr:'',
    stdout: JSON.stringify({type:'version'})+'\n'+JSON.stringify({type:'diagnostic',diagnostic:{severity:'error',address,summary,detail:''}}) });
  try {
    const settle = startCreateAttempt(root,address,'reviewed');
    for (const failed of [result(address,summary({...denied,metadata:{permission:'recaptchaenterprise.keys.get'}})),
      result(address,summary(denied).replace('Error creating Key','Error reading Key')),
      result(address,'key operation did not receive a response'), result('different.website',summary(denied)),
      {...result(address,summary(denied)),truncated:true as const}]) {
      settle(failed,'failed');
      expect(hasCreateAttempt(root,address)).toBe(true);
    }
    settle(result(address,summary(denied)),'failed');
    expect(hasCreateAttempt(root,address)).toBe(false);
  } finally { rmSync(root,{recursive:true, force:true}); }
});
