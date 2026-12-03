import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getDataDir } from './paths.js';
import { HYPERVIBE_VERSION } from '../../version.js';
import type { Project } from '../../domain/entities/project.entity.js';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonical(entry)]));
  }
  return value;
}

export function setupDataDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

/** All inputs come from the original native record, including material omitted from its public report. */
export function reviewDigest(kind: 'run' | 'setup' | 'probe', projectId: string, targetId: string, planId: string, plan: unknown): string {
  return setupDataDigest(['hypervibe-review-v1', kind, projectId, targetId, planId, plan]);
}

/** SQLite may access companion files even on a read-only connection. */
export function regularReviewDatabase(file: string): boolean {
  for (const suffix of ['', '-journal', '-shm', '-wal']) {
    const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
    if (!stat && !suffix) return false;
    if (stat && !stat.isFile()) throw new Error('The local review database must use regular files.');
  }
  return true;
}

type SetupStatus = 'running' | 'applied' | 'failed';
export interface SetupExecution {
  projectId: string;
  targetId: string;
  planId: string;
  digest: string;
  status: SetupStatus;
  updatedAt: string;
  verification?: { verifiedAt: string; jobUid: string };
}

function journal(dataDir: string, write: boolean): Database.Database | undefined {
  const root = fs.lstatSync(dataDir, { throwIfNoEntry: false });
  if (!root && !write) return;
  if (!root?.isDirectory()) throw new Error('The local review directory is unavailable.');
  const file = path.join(dataDir, 'local-reviews.sqlite');
  if (!regularReviewDatabase(file)) {
    if (!write) return;
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!regularReviewDatabase(file)) throw new Error('The local review database is unavailable.');
  }
  const db = new Database(file, { readonly: !write, fileMustExist: true });
  if (write) {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS approvals (
        planId TEXT NOT NULL, digest TEXT NOT NULL, displayDigest TEXT NOT NULL, approvedAt TEXT NOT NULL, ownerId TEXT, PRIMARY KEY (planId, digest)
      );
      CREATE TABLE IF NOT EXISTS chat_setup_previews (
        projectId TEXT NOT NULL, provider TEXT NOT NULL, previewId TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (projectId, provider)
      );
      CREATE TABLE IF NOT EXISTS setup_history (
        projectId TEXT NOT NULL, targetId TEXT NOT NULL, planId TEXT NOT NULL, digest TEXT NOT NULL,
        status TEXT NOT NULL, updatedAt TEXT NOT NULL, PRIMARY KEY (projectId, targetId, planId, digest)
      );
      CREATE TABLE IF NOT EXISTS setup_verifications (
        projectId TEXT NOT NULL, targetId TEXT NOT NULL, planId TEXT NOT NULL, digest TEXT NOT NULL,
        attemptStatus TEXT NOT NULL, attemptUpdatedAt TEXT NOT NULL, verifiedAt TEXT NOT NULL, jobUid TEXT NOT NULL,
        PRIMARY KEY (projectId, targetId, planId, digest)
      );`);
      db.transaction(() => {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('approvals') WHERE name='ownerId'").get()) {
          db.exec('ALTER TABLE approvals ADD COLUMN ownerId TEXT');
        }
      }).immediate();
    } catch (error) { db.close(); throw error; }
  }
  return db;
}

/**
 * Only the current preview can be approved. A different plan replaces it, and a
 * matching approval consumes it in the same transaction before provider setup starts.
 */
export function reviewChatSetup(project: Project, provider: 'aws' | 'azure', plan: unknown, submittedId?: string):
  { approved: true } | { approved: false; setupPreviewId: string } {
  const digest = setupDataDigest({ version: HYPERVIBE_VERSION, projectName: project.name, plan });
  const db = journal(getDataDir(), true)!;
  try {
    return db.transaction(() => {
      const saved = db.prepare('SELECT previewId, digest FROM chat_setup_previews WHERE projectId=? AND provider=?')
        .get(project.id, provider) as { previewId: string; digest: string } | undefined;
      if (saved?.digest === digest) {
        if (submittedId !== saved.previewId) return { approved: false as const, setupPreviewId: saved.previewId };
        db.prepare('DELETE FROM chat_setup_previews WHERE projectId=? AND provider=?').run(project.id, provider);
        return { approved: true as const };
      }
      const setupPreviewId = randomUUID();
      db.prepare('INSERT OR REPLACE INTO chat_setup_previews(projectId, provider, previewId, digest) VALUES (?, ?, ?, ?)')
        .run(project.id, provider, setupPreviewId, digest);
      return { approved: false as const, setupPreviewId };
    }).immediate();
  } finally { db.close(); }
}

export function readReviewApproval(dataDir: string, planId: string, digest: string): {approvedAt: string} | undefined {
  const db = journal(dataDir, false);
  try {
    return db?.prepare('SELECT approvedAt FROM approvals WHERE planId=? AND digest=?').get(planId, digest) as {approvedAt:string} | undefined;
  } finally { db?.close(); }
}

export function readReviewHistory(dataDir: string) {
  const db = journal(dataDir, false);
  try {
    const approvals = (db?.prepare('SELECT * FROM approvals').all() ?? []) as {planId:string; digest:string; displayDigest:string; approvedAt:string; ownerId?:string|null}[];
    // Old review journals stay readable without writing a schema migration.
    const hasReceipts = db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='setup_verifications'").get();
    const rows = (hasReceipts ? db!.prepare(`SELECT h.*, v.verifiedAt, v.jobUid FROM setup_history h
      LEFT JOIN setup_verifications v ON v.projectId=h.projectId AND v.targetId=h.targetId AND v.planId=h.planId
        AND v.digest=h.digest AND v.attemptStatus=h.status AND v.attemptUpdatedAt=h.updatedAt`).all()
      : db?.prepare('SELECT * FROM setup_history').all() ?? []) as (SetupExecution & { verifiedAt?: string; jobUid?: string })[];
    const setups: SetupExecution[] = rows.map(({ verifiedAt, jobUid, ...row }) =>
      verifiedAt && jobUid ? { ...row, verification: { verifiedAt, jobUid } } : row);
    return { approvals, setups };
  } finally { db?.close(); }
}

/** The only browser write. Re-read eligibility while serializing duplicate submissions. */
export function recordReviewApproval(dataDir: string, planId: string, digest: string, displayDigest: string, verify: () => boolean, ownerId?: string): void {
  const db = journal(dataDir, true)!;
  try {
    db.transaction(() => {
      if (!verify()) throw new Error('This plan changed or is no longer awaiting approval. Open its current review.');
      db.prepare('INSERT OR IGNORE INTO approvals (planId,digest,displayDigest,approvedAt,ownerId) VALUES (?,?,?,?,?)')
        .run(planId, digest, displayDigest, new Date().toISOString(), ownerId ?? null);
    }).immediate();
  } finally { db.close(); }
}

/** Written only by the setup executor after validating the exact saved setup plan. */
export function recordSetupReviewExecution(dataDir: string, projectId: string, targetId: string, planId: string, digest: string, status: SetupStatus): void {
  const db = journal(dataDir, true)!;
  try {
    db.prepare(`INSERT INTO setup_history (projectId,targetId,planId,digest,status,updatedAt) VALUES (?,?,?,?,?,?)
      ON CONFLICT (projectId,targetId,planId,digest) DO UPDATE SET status=excluded.status, updatedAt=excluded.updatedAt`)
      .run(projectId, targetId, planId, digest, status, new Date().toISOString());
  } finally { db.close(); }
}

/** Add a later observation without rewriting the time or outcome of the original apply attempt. */
export function recordBucketJobVerification(dataDir: string, attempt: SetupExecution, displayDigest: string, jobUid: string): void {
  const db = journal(dataDir, true)!;
  const key = [attempt.projectId, attempt.targetId, attempt.planId, attempt.digest];
  try {
    db.transaction(() => {
      const original = db.prepare(`SELECT 1 FROM setup_history h JOIN approvals a USING(planId,digest)
        WHERE h.projectId=? AND h.targetId=? AND h.planId=? AND h.digest=? AND h.status=? AND h.updatedAt=?
          AND h.status IN ('failed','running') AND a.displayDigest=? AND a.approvedAt<=h.updatedAt`)
        .get(...key, attempt.status, attempt.updatedAt, displayDigest);
      if (!original) throw new Error('The original setup attempt or browser approval changed before verification finished.');
      db.prepare(`INSERT OR IGNORE INTO setup_verifications
        (projectId,targetId,planId,digest,attemptStatus,attemptUpdatedAt,verifiedAt,jobUid) VALUES (?,?,?,?,?,?,?,?)`)
        .run(...key, attempt.status, attempt.updatedAt, new Date().toISOString(), jobUid);
      if (!db.prepare(`SELECT 1 FROM setup_verifications WHERE projectId=? AND targetId=? AND planId=? AND digest=?
        AND attemptStatus=? AND attemptUpdatedAt=? AND jobUid=?`).get(...key, attempt.status, attempt.updatedAt, jobUid)) {
        throw new Error('A different setup or job identity is already recorded for this verification.');
      }
    }).immediate();
  } finally { db.close(); }
}
