import { operatorLogin } from '../../lib/operator-login.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getDataDir } from './paths.js';
import { HYPERVIBE_VERSION } from '../../version.js';
import type { Project } from '../../domain/entities/project.entity.js';
import type { ReviewArtifact } from './local-review-files.js';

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
      CREATE TABLE IF NOT EXISTS access_reviews (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, project TEXT NOT NULL, target TEXT NOT NULL, region TEXT NOT NULL,
        permissions TEXT NOT NULL, createdAt TEXT NOT NULL, stage TEXT NOT NULL, signedInAs TEXT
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
        if (!db.prepare("SELECT 1 FROM pragma_table_info('access_reviews') WHERE name='signedInAs'").get()) {
          db.exec('ALTER TABLE access_reviews ADD COLUMN signedInAs TEXT');
        }
      }).immediate();
    } catch (error) { db.close(); throw error; }
  }
  return db;
}

/** Only the text shown in the access review belongs in history. Sessions and native setup plans can contain credentials. */
interface AccessReviewDisplay {
  project: string;
  target: string;
  region: string;
  signedInAs?: string;
  note?: string;
  changes: Array<{ change: string; state: 'create' | 'update' | 'ok' }>;
}
type AccessProvider = 'aws' | 'azure';

// The public history link must not reveal the ID used to confirm a still-pending chat preview.
function accessHistoryId(id: string) { return 'access-' + setupDataDigest(['access-history', id]); }

function saveAccessPreview(db: Database.Database, id: string, provider: AccessProvider, display: AccessReviewDisplay) {
  const permissions = display.changes.map(({ change, state }) => state === 'ok' ? change + ' (already in place)' : change);
  if (display.note) permissions.unshift(display.note);
  db.prepare(`INSERT OR IGNORE INTO access_reviews (id,provider,project,target,region,permissions,createdAt,stage,signedInAs)
    VALUES (?,?,?,?,?,?,?,'preview',?)`).run(accessHistoryId(id), provider, display.project, display.target, display.region, JSON.stringify(permissions), new Date().toISOString(), display.signedInAs ?? null);
}

export function browserAccessPreview(provider: AccessProvider, display: AccessReviewDisplay): string {
  const db = journal(getDataDir(), true)!;
  try {
    const id = randomUUID();
    saveAccessPreview(db, id, provider, display);
    return id;
  } finally { db.close(); }
}

function recordAccessStage(id: string, stage: 'approved' | 'completed' | 'failed') {
  const db = journal(getDataDir(), true)!;
  try {
    const saved = db.prepare('UPDATE access_reviews SET stage=? WHERE id=? AND stage=?')
      .run(stage, accessHistoryId(id), stage === 'approved' ? 'preview' : 'approved');
    if (!saved.changes) throw new Error('The saved access review could not record the setup status.');
  } finally { db.close(); }
}

/** Called only after browser or chat authorization. An interrupted setup keeps its approval without inventing an outcome. */
export async function runReviewedAccess<T extends { status: string; message: string }>(via: 'browser' | 'chat', id: string, apply: () => Promise<T>): Promise<T> {
  // Chat records approval atomically when it consumes the submitted preview.
  if (via === 'browser') recordAccessStage(id, 'approved');
  let result: T;
  try { result = await apply(); }
  catch (error) {
    try { recordAccessStage(id, 'failed'); } catch { /* Preserve the original setup failure. */ }
    throw error;
  }
  try { recordAccessStage(id, result.status === 'connected' ? 'completed' : 'failed'); }
  catch { return { ...result, message: result.message + ' Saved reviews could not record this outcome.' }; }
  return result;
}

export function savedAccessReviews(dataDir: string, wanted?: string): ReviewArtifact[] {
  if (wanted && !wanted.startsWith('access-')) return [];
  const db = journal(dataDir, false);
  try {
    if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='access_reviews'").get()) return [];
    const rows = db.prepare("SELECT * FROM access_reviews WHERE provider IN ('aws','azure') AND stage IN ('preview','approved','completed','failed') AND json_valid(permissions) AND json_type(permissions)='array'" +
      (wanted ? ' AND id=?' : '')).all(...(wanted ? [wanted] : [])) as {
      id: string; provider: AccessProvider; project: string; target: string; region: string; permissions: string; createdAt: string;
      stage: 'preview' | 'approved' | 'completed' | 'failed'; signedInAs?: string | null;
    }[];
    const labels = { preview: 'Preview', approved: 'Approved · No completion recorded', completed: 'Setup completed', failed: 'Setup failed' };
    return rows.flatMap(row => {
      const permissions: unknown[] = JSON.parse(row.permissions);
      if (!permissions.every((value): value is string => typeof value === 'string')) return [];
      return [{ id: row.id, kind: 'access', title: (row.provider === 'aws' ? 'AWS' : 'Azure') + ' access setup',
        project: row.project, accessScope: row.target + ' · ' + row.region, createdAt: row.createdAt, aliases: [], status: labels[row.stage],
        ...(typeof row.signedInAs === 'string' && row.signedInAs ? { cloudAccount: { status: 'signed_in' as const, user: row.signedInAs } } : {}),
        ...(row.stage === 'completed' || row.stage === 'failed' ? { previouslyApproved: true as const } : {}),
        details: permissions.length ? permissions : ['The review listed no permission changes.'],
      }];
    });
  } finally { db?.close(); }
}

/**
 * Only the current preview can be approved. A different plan replaces it, and a
 * matching approval consumes it in the same transaction before provider setup starts.
 */
export function reviewChatSetup(project: Project, provider: AccessProvider, plan: unknown, display: AccessReviewDisplay, submittedId?: string):
  { approved: boolean; setupPreviewId: string } {
  const login = operatorLogin(provider, project.name);
  if (login?.isCurrent && !login.isCurrent()) throw new Error('Your account choice changed. Preview setup again.');
  const digest = setupDataDigest({ version: HYPERVIBE_VERSION, projectName: project.name, plan, ...(login?.identity && { operator: login.key }) });
  const db = journal(getDataDir(), true)!;
  try {
    return db.transaction(() => {
      const saved = db.prepare('SELECT previewId, digest FROM chat_setup_previews WHERE projectId=? AND provider=?')
        .get(project.id, provider) as { previewId: string; digest: string } | undefined;
      if (saved?.digest === digest) {
        // A preview from before history was added can still be confirmed under its original authorization.
        saveAccessPreview(db, saved.previewId, provider, display);
        if (submittedId !== saved.previewId) return { approved: false as const, setupPreviewId: saved.previewId };
        db.prepare('DELETE FROM chat_setup_previews WHERE projectId=? AND provider=?').run(project.id, provider);
        db.prepare("UPDATE access_reviews SET stage='approved' WHERE id=? AND stage='preview'").run(accessHistoryId(saved.previewId));
        return { approved: true, setupPreviewId: saved.previewId };
      }
      const setupPreviewId = randomUUID();
      saveAccessPreview(db, setupPreviewId, provider, display);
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
