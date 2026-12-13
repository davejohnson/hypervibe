import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { ensurePrivateDirectory, hardenPrivateFile } from '../storage/paths.js';
import { getDb } from './sqlite.adapter.js';
import type { TransferResources } from '../providers/gcp/gcp-data.client.js';

/** A move stores only non-secret evidence in the same journal as its temporary job. */
interface JournalEntry extends TransferResources {
  databaseMoveFingerprint?: string;
  confirmedCopy?: { tables: number; rows: string };
}

function leaseFile(projectId: string, target: string) {
  const scope = createHash('sha256').update(JSON.stringify([projectId, target])).digest('hex');
  return path.join(path.dirname(getDb().name), 'migration-targets', scope + '.db');
}

export function readMigrationSourcePause(projectId: string, target: string): string | undefined {
  const file = leaseFile(projectId, target);
  if (!existsSync(file)) return undefined;
  const db = new Database(file, { readonly: true, timeout: 0 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_pause'").get()) return undefined;
    return (db.prepare('SELECT fingerprint FROM source_pause WHERE id=1').get() as { fingerprint: string } | undefined)?.fingerprint;
  } finally { db.close(); }
}

/**
 * One controller in this Hypervibe installation may operate a migration target at a
 * time. A dedicated SQLite file lets unrelated environments and ordinary state writes
 * proceed. EXCLUSIVE locking_mode retains the OS lock across committed checkpoints
 * and releases it when the process exits, including on a crash.
 */
export function acquireMigrationTargetLease(projectId: string, target: string) {
  const file = leaseFile(projectId, target);
  ensurePrivateDirectory(path.dirname(file));
  hardenPrivateFile(file);
  const db = new Database(file, { timeout: 0 });
  try {
    hardenPrivateFile(file);
    db.pragma('locking_mode = EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE');
    db.exec('CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY CHECK (id = 1), resources TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS source_pause (id INTEGER PRIMARY KEY CHECK (id = 1), fingerprint TEXT NOT NULL)');
    db.exec('COMMIT');
    const pending = (): JournalEntry | undefined => {
      const row = db.prepare('SELECT resources FROM pending WHERE id = 1').get() as { resources: string } | undefined;
      return row ? JSON.parse(row.resources) as JournalEntry : undefined;
    };
    return {
      pending,
      sourcePause(): string | undefined {
        const row = db.prepare('SELECT fingerprint FROM source_pause WHERE id = 1').get() as { fingerprint: string } | undefined;
        return row?.fingerprint;
      },
      recordSourcePause(fingerprint: string | null) {
        if (fingerprint === null) db.prepare('DELETE FROM source_pause WHERE id = 1').run();
        else db.prepare('INSERT OR REPLACE INTO source_pause (id, fingerprint) VALUES (1, ?)').run(fingerprint);
      },
      record(resources: JournalEntry | null) {
        if (resources === null) {
          db.prepare('DELETE FROM pending WHERE id = 1').run();
          return;
        }
        // A receipt can gain the native UID and then the verified result of that same job.
        const previous = pending();
        const fixed = ({ jobUid: _uid, recordedAt: _at, confirmedCopy: _confirmed, ...rest }: JournalEntry) => rest;
        if (previous && (!isDeepStrictEqual(fixed(previous), fixed(resources))
          || (previous.jobUid !== undefined && previous.jobUid !== resources.jobUid)
          || (previous.confirmedCopy && !isDeepStrictEqual(previous.confirmedCopy, resources.confirmedCopy)))) {
          throw new Error('An earlier transfer still has outstanding cleanup.');
        }
        db.prepare('INSERT OR REPLACE INTO pending (id, resources) VALUES (1, ?)').run(JSON.stringify(resources));
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    if (error instanceof Database.SqliteError && error.code === 'SQLITE_BUSY') return undefined;
    throw error;
  }
}

export type MigrationTargetLease = NonNullable<ReturnType<typeof acquireMigrationTargetLease>>;
