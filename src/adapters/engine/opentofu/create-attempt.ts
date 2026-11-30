import fs from 'node:fs';
import path from 'node:path';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { hardenPrivateFile, PRIVATE_FILE_MODE } from '../../storage/paths.js';
import type { TofuRunResult } from './runner.js';

function marker(root: string, address: string) {
  return path.join(root, 'create-attempt-' + canonicalJsonSha256(address) + '.json');
}

export function hasCreateAttempt(root: string, address: string) {
  return hardenPrivateFile(marker(root, address));
}

/** A cloud-assigned ID cannot be queried after a lost create response. Keep a
 * write-ahead record until complete native events establish no create began. */
export function startCreateAttempt(root: string, address: string, planId: string) {
  const file = marker(root, address);
  fs.writeFileSync(file, JSON.stringify({ address, planId }), { flag: 'wx', mode: PRIVATE_FILE_MODE, flush: true });
  return (result: TofuRunResult, outcome: string | undefined) => {
    if (result.interrupted || result.truncated || result.exitCode === null || result.exitCode === 0) return;
    const events = result.stdout.trim().split('\n').map(line => {
      try { return JSON.parse(line); } catch { return null; }
    });
    if (!events.some(event => event?.type === 'version') || events.some(event => !event)) return;
    const denied = address === 'aws_kms_key.state' && events.some(event =>
      event.type === 'diagnostic' && event.diagnostic?.severity === 'error' && event.diagnostic.address === address &&
      /operation error KMS: CreateKey,\s*https response error StatusCode: 40[13],.*?api error AccessDeniedException:/i.test(String(event.diagnostic.detail)));
    if (outcome === 'not_started' || denied) fs.unlinkSync(file);
  };
}
