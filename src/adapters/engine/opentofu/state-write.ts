import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { hardenPrivateFile, PRIVATE_FILE_MODE } from '../../storage/paths.js';
import { fileDigest, type EngineStatePaths } from './workspace.js';

export function stateWriteReceiptPath(paths: EngineStatePaths): string {
  return path.join(paths.root, 'latest-state-write.json');
}

function legacyCutoff(paths: EngineStatePaths): string {
  return path.join(paths.root, 'legacy-state-evidence-retired');
}

const receiptSchema = z.object({
  planId: z.string(), startedAt: z.iso.datetime({ precision: 3 }), priorDigest: z.string().regex(/^[a-f0-9]{64}$/),
  checksum: z.string(),
}).strict();

function receiptChecksum(receipt: { planId: string | null; startedAt: string; priorDigest: string | null }): string {
  return createHash('sha256').update(JSON.stringify([receipt.planId, receipt.startedAt, receipt.priorDigest])).digest('hex');
}

/** A reviewed setup holds its partition lock through this write and the native mutation.
 * Other writes supersede any outstanding evidence without recording a state digest. */
export function recordStateWrite(paths: EngineStatePaths, planId?: string): void {
  const file = stateWriteReceiptPath(paths);
  const present = hardenPrivateFile(paths.statePath);
  const legacy = fs.lstatSync(path.join(paths.root, 'backups'), { throwIfNoEntry: false });
  if (!planId && !legacy && !fs.lstatSync(file, { throwIfNoEntry: false })) return;
  // Keep the cutoff independently so losing the latest receipt cannot revive an older review.
  if (legacy && !hardenPrivateFile(legacyCutoff(paths))) {
    fs.writeFileSync(legacyCutoff(paths), '', { flag: 'wx', mode: PRIVATE_FILE_MODE });
  }
  const priorDigest = planId && present ? fileDigest(paths.statePath) : null;
  const receipt = { planId: planId ?? null, startedAt: new Date().toISOString(), priorDigest };
  const temp = path.join(paths.root, randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...receipt, checksum: receiptChecksum(receipt) }), { flag: 'wx', mode: PRIVATE_FILE_MODE });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Older releases named encrypted pre-write state files with an ISO timestamp and plan ID.
 * Compare only their digests and require that no subsequent write superseded their evidence. */
export function stateBeforeReviewedWrite(paths: EngineStatePaths, planId: string): { stamp: string; digest: string } | undefined {
  const legacy = path.join(paths.root, 'backups');
  const oldDirectory = fs.lstatSync(legacy, { throwIfNoEntry: false });
  if (oldDirectory && !oldDirectory.isDirectory()) return;
  const copies = oldDirectory ? fs.readdirSync(legacy).filter(name => name.endsWith('.tfstate')).sort() : [];
  const latest = copies.at(-1);
  const suffix = '-' + planId + '.tfstate';
  const file = stateWriteReceiptPath(paths);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.size > 1024) return;
    const parsed = receiptSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!parsed.success || parsed.data.planId !== planId || parsed.data.checksum !== receiptChecksum(parsed.data)) return;
    const stamp = parsed.data.startedAt.replace(/[:.]/g, '-');
    if (latest && (latest.slice(0, 24) >= stamp || copies.some(name => name.endsWith(suffix)))) return;
    return { stamp, digest: parsed.data.priorDigest };
  }
  if (fs.lstatSync(legacyCutoff(paths), { throwIfNoEntry: false })) return;
  const stamp = latest?.slice(0, 24);
  if (!stamp || !/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(stamp) || latest !== stamp + suffix ||
      copies.filter(name => name.endsWith(suffix)).length !== 1) return;
  const snapshot = path.join(legacy, latest);
  if (!fs.lstatSync(snapshot).isFile()) return;
  return { stamp, digest: fileDigest(snapshot) };
}
