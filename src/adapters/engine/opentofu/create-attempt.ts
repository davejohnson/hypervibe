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

/** Google may return an error after POST has allocated a key. Only a structured denial
 * of keys.create itself establishes that this POST lacked permission to create it. */
function googleKeyCreationDenied(summary: unknown): boolean {
  const permission = 'recaptchaenterprise.keys.create';
  if (typeof summary !== 'string' || !summary.startsWith(`Error creating Key: googleapi: Error 403: Permission '${permission}' denied on resource`)) return false;
  const details = summary.indexOf('\nDetails:');
  if (details < 0) return false;
  const start = summary.indexOf('[', details);
  const end = summary.lastIndexOf(']');
  if (start < 0 || end <= start) return false;
  try {
    const info: unknown = JSON.parse(summary.slice(start, end + 1));
    return Array.isArray(info) && info.some(entry => entry?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo'
      && entry.domain === 'googleapis.com' && entry.reason === 'IAM_PERMISSION_DENIED' && entry.metadata?.permission === permission);
  } catch { return false; }
}

/** Cloudflare answered the create request itself with 401 or 403, so it made no widget.
 * Any other failure, a server error included, may have made one. */
function turnstileCreationDenied(diagnostic: { summary?: unknown; detail?: unknown }): boolean {
  return diagnostic.summary === 'failed to make http request' && typeof diagnostic.detail === 'string'
    && /^POST "[^"\s]+\/accounts\/[a-f0-9]{32}\/challenges\/widgets": 40[13] /.test(diagnostic.detail);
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
    const denied = events.some(event =>
      event.type === 'diagnostic' && event.diagnostic?.severity === 'error' && event.diagnostic.address === address &&
      (address === 'aws_kms_key.state' && /operation error KMS: CreateKey,\s*https response error StatusCode: 40[13],.*?api error AccessDeniedException:/i.test(String(event.diagnostic.detail))
        || address === 'google_recaptcha_enterprise_key.website' && googleKeyCreationDenied(event.diagnostic.summary)
        || address === 'cloudflare_turnstile_widget.website' && turnstileCreationDenied(event.diagnostic)));
    if (outcome === 'not_started' || denied) fs.unlinkSync(file);
  };
}
