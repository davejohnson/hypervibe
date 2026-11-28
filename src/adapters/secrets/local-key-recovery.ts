import Database from 'better-sqlite3';
import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';

const restore = 'Restore the original .secret-key from its private backup or supply the original HYPERVIBE_SECRET_KEY before continuing.';

/** Only the four identity directories below engine/ contain durable OpenTofu partitions. */
function engineNeedsKey(directory: string, depth = 0): boolean {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error(restore);
  return readdirSync(directory, { withFileTypes: true }).some(entry => {
    if (depth === 0 && ['bin', 'plugins', 'work'].includes(entry.name)) return false;
    if (entry.isSymbolicLink()) throw new Error(restore);
    if (depth < 4) return entry.isDirectory() && engineNeedsKey(path.join(directory, entry.name), depth + 1);
    if (entry.name === 'passphrase.enc' || entry.name.startsWith('terraform.tfstate')) return true;
    return ['plans', 'backups'].includes(entry.name) && readdirSync(path.join(directory, entry.name)).length > 0;
  });
}

/** Installed clients can create the database before they have anything to encrypt. Test persisted records
 * rather than the presence of the database. Read neither credentials nor plan values into diagnostics. */
function databaseNeedsKey(file: string): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return ['-wal', '-journal'].some(suffix => !!lstatSync(file + suffix, { throwIfNoEntry: false }));
  if (!stat.isFile()) throw new Error(restore);
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    for (const table of ['connections', 'integration_keys', 'project_owner_derivations', 'project_owner_journals']) {
      if (hasTable.get(table) && db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) return true;
    }
    for (const [table, column] of [['components', 'bindings'], ['environments', 'platform_bindings'], ['runs', 'plan']]) {
      if (hasTable.get(table) && db.prepare('SELECT 1 FROM ' + table + ', json_tree(' + column
        + ") AS entry WHERE entry.type = 'text' AND lower(entry.key) LIKE '%encrypted' LIMIT 1").get()) return true;
    }
    return false;
  } finally { db.close(); }
}

export function assertNewLocalKeyIsSafe(dataDir: string): void {
  try {
    if (!engineNeedsKey(path.join(dataDir, 'engine')) && !databaseNeedsKey(path.join(dataDir, 'hypervibe.db'))) return;
  } catch {
    throw new Error('Hypervibe could not verify whether the saved state needs its missing encryption key. ' + restore);
  }
  throw new Error('Saved private records need their missing encryption key. ' + restore);
}
