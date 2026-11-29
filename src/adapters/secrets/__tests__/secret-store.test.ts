import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  lstatSync,
  mkdtempSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { initializeDatabase, SqliteAdapter } from '../../db/sqlite.adapter.js';
import { SecretStore, databasePasswordDomain, deriveProjectSecret, getSecretStore, managedSecretDomain } from '../secret-store.js';
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
} from '../../storage/paths.js';

const originalDataDir = process.env.HYPERVIBE_DATA_DIR;
const originalSecretKey = process.env.HYPERVIBE_SECRET_KEY;
let dataDir: string;

function mode(filePath: string): number {
  return lstatSync(filePath).mode & 0o777;
}

beforeEach(() => {
  SecretStore.resetInstance();
  dataDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-secret-store-'));
  process.env.HYPERVIBE_DATA_DIR = dataDir;
  delete process.env.HYPERVIBE_SECRET_KEY;
});

afterEach(() => {
  SecretStore.resetInstance();
  if (originalDataDir === undefined) {
    delete process.env.HYPERVIBE_DATA_DIR;
  } else {
    process.env.HYPERVIBE_DATA_DIR = originalDataDir;
  }
  if (originalSecretKey === undefined) {
    delete process.env.HYPERVIBE_SECRET_KEY;
  } else {
    process.env.HYPERVIBE_SECRET_KEY = originalSecretKey;
  }
});

describe.skipIf(process.platform === 'win32')('SecretStore local key security', () => {
  it('creates an owner-only key and preserves authenticated encryption', () => {
    chmodSync(dataDir, 0o755);

    const store = getSecretStore();
    const encrypted = store.encrypt('private test value');

    expect(store.decrypt(encrypted)).toBe('private test value');
    expect(mode(dataDir)).toBe(PRIVATE_DIRECTORY_MODE);
    expect(mode(path.join(dataDir, '.secret-key'))).toBe(PRIVATE_FILE_MODE);
    expect(statSync(path.join(dataDir, '.secret-key')).size).toBe(64);
  });

  it('initializes encryption after a fresh CLI database and preserves restored encrypted connections', () => {
    SqliteAdapter.resetInstance();
    const db = initializeDatabase().getDb();
    const encrypted = getSecretStore().encrypt('private fixture');
    const keyFile = path.join(dataDir, '.secret-key');
    const originalKey = readFileSync(keyFile);
    db.prepare("INSERT INTO connections (id, provider, credentials_encrypted) VALUES ('record', 'fixture', ?)").run(encrypted);
    SqliteAdapter.resetInstance();
    SecretStore.resetInstance();
    unlinkSync(keyFile);

    expect(() => getSecretStore()).toThrow(/restore.*original.*key/i);
    expect(existsSync(keyFile)).toBe(false);
    writeFileSync(keyFile, originalKey, { mode: 0o600 });
    const recovered = new Database(path.join(dataDir, 'hypervibe.db'), { readonly: true });
    try {
      const row = recovered.prepare('SELECT credentials_encrypted FROM connections').get() as { credentials_encrypted: string };
      expect(getSecretStore().decrypt(row.credentials_encrypted)).toBe('private fixture');
    } finally { recovered.close(); }
  });

  it('preserves an engine-only recovery when the SQLite database is unavailable', () => {
    const engine = path.join(dataDir, 'engine', 'gcp', 'project', 'environment', 'environment');
    mkdirSync(engine, { recursive: true });
    const passphrase = getSecretStore().encrypt('private engine key');
    writeFileSync(path.join(engine, 'passphrase.enc'), passphrase);
    SecretStore.resetInstance();
    unlinkSync(path.join(dataDir, '.secret-key'));
    expect(() => getSecretStore()).toThrow(/restore.*original.*key/i);
    expect(existsSync(path.join(dataDir, '.secret-key'))).toBe(false);
  });

  it('repairs permissive permissions on an existing key and directory', () => {
    const keyFile = path.join(dataDir, '.secret-key');
    chmodSync(dataDir, 0o755);
    writeFileSync(keyFile, '00'.repeat(32), { mode: 0o644 });

    getSecretStore();

    expect(mode(dataDir)).toBe(PRIVATE_DIRECTORY_MODE);
    expect(mode(keyFile)).toBe(PRIVATE_FILE_MODE);
  });

  it('refuses to load a key through a symbolic link', () => {
    const target = path.join(dataDir, 'target-key');
    writeFileSync(target, '00'.repeat(32), { mode: 0o600 });
    symlinkSync(target, path.join(dataDir, '.secret-key'));

    expect(() => getSecretStore()).toThrow(/symbolic link/i);
  });

  it('rejects malformed injected keys without echoing their value', () => {
    process.env.HYPERVIBE_SECRET_KEY = 'not-a-valid-key';

    expect(() => getSecretStore()).toThrow(
      /HYPERVIBE_SECRET_KEY is corrupt.*64 hexadecimal characters/i
    );
  });
});

describe('SecretStore stored ciphertext compatibility', () => {
  it('decrypts sodium-native 4 ciphertext and rejects a modified ciphertext', () => {
    process.env.HYPERVIBE_SECRET_KEY = '42'.repeat(32);
    // Generated with sodium-native 4.3.3, this synthetic key and a 24-byte
    // 0x24 nonce. Persisted values must survive the native-library upgrade.
    const encrypted = 'JCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkLx8LZfou4JQceoU9hfNQsCGMo0Wlt8p002B+4YfQyZHWKASlwzQQbImqjUw=';
    const store = getSecretStore();

    expect(store.decrypt(encrypted)).toBe('saved before sodium-native 5');

    const modified = Buffer.from(encrypted, 'base64');
    modified[modified.length - 1] ^= 1;
    expect(() => store.decrypt(modified.toString('base64'))).toThrow(/authentication failed/);
  });
});

describe('SecretStore deterministic secret derivation', () => {
  it('preserves existing app secrets and database password generations across an upgrade', () => {
    SqliteAdapter.resetInstance();
    try {
      const db = initializeDatabase().getDb();
      const cipher = getSecretStore();
      // A previous release stored a scoped seed and the credentials generated before that seed existed.
      const retainedKey = '7002ad092b7eb0076536ffa0c14a8125edf15be7a6985f5d9a95db0ba2d04695';
      const encrypted = cipher.encryptObject({ seed: '11'.repeat(32), legacy: { [retainedKey]: '22'.repeat(32) } });
      db.prepare('INSERT INTO projects(id, name) VALUES (?, ?)').run('project-id', 'site');
      db.prepare('INSERT INTO project_owner_derivations(project_id, project_name, encrypted) VALUES (?, ?, ?)')
        .run('project-id', 'site', encrypted);
      const app = { project: 'site', environment: 'production', key: 'COOKIE_KEY', generation: '1' };
      const database = { project: 'project-id', environment: 'env-id', component: 'database-id', role: 'writer', generation: '2' };
      expect(deriveProjectSecret(managedSecretDomain, app).toString('hex')).toBe('22'.repeat(32));
      expect(deriveProjectSecret(databasePasswordDomain, database).toString('hex'))
        .toBe('3031d46e73590e68cb0978c8b1a88391e611c17a20d368ed2feae2d37abd0912');
      const other = { ...app, project: 'project-id' };
      expect(deriveProjectSecret(managedSecretDomain, other)).toEqual(cipher.deriveSecret(managedSecretDomain, other));

      db.prepare('DELETE FROM projects WHERE id = ?').run('project-id');
      db.prepare('INSERT INTO projects(id, name) VALUES (?, ?)').run('replacement-id', 'site');
      expect(deriveProjectSecret(managedSecretDomain, app).equals(cipher.deriveSecret(managedSecretDomain, app))).toBe(true);
    } finally {
      SqliteAdapter.resetInstance();
    }
  });

  it('matches the pinned version-one derivation vector', () => {
    process.env.HYPERVIBE_SECRET_KEY = '00'.repeat(32);

    const derived = getSecretStore().deriveSecret('application-secret', {
      environment: 'production',
      generation: '1',
      key: 'SESSION_SECRET',
      project: 'hypervibe',
    });

    expect(derived).toHaveLength(32);
    expect(derived.toString('hex')).toBe(
      '71c00c858b6e4e15f34b9e86c0e9afa826fadd1fae683fe894ab7878db2d17aa'
    );
    derived.fill(0);
  });

  it('is stable for canonically equivalent context', () => {
    process.env.HYPERVIBE_SECRET_KEY = '11'.repeat(32);
    const store = getSecretStore();
    const first = store.deriveSecret('application-secret', {
      project: 'hypervibe',
      environment: 'production',
    });
    const reordered = store.deriveSecret('application-secret', {
      environment: 'production',
      project: 'hypervibe',
    });

    expect(reordered).toEqual(first);
    first.fill(0);
    reordered.fill(0);
  });

  it('separates domains, context fields, and ambiguous concatenations', () => {
    process.env.HYPERVIBE_SECRET_KEY = '22'.repeat(32);
    const store = getSecretStore();
    const baseline = store.deriveSecret('application-secret', {
      environment: 'production',
      generation: '1',
      project: 'hypervibe',
    });
    const otherDomain = store.deriveSecret('other-secret', {
      environment: 'production',
      generation: '1',
      project: 'hypervibe',
    });
    const otherContext = store.deriveSecret('application-secret', {
      environment: 'staging',
      generation: '1',
      project: 'hypervibe',
    });
    const nextGeneration = store.deriveSecret('application-secret', {
      environment: 'production',
      generation: '2',
      project: 'hypervibe',
    });
    const firstBoundary = store.deriveSecret('application-secret', {
      first: 'ab',
      second: 'c',
    });
    const secondBoundary = store.deriveSecret('application-secret', {
      first: 'a',
      second: 'bc',
    });

    expect(otherDomain).not.toEqual(baseline);
    expect(otherContext).not.toEqual(baseline);
    expect(nextGeneration).not.toEqual(baseline);
    expect(secondBoundary).not.toEqual(firstBoundary);
    for (const secret of [
      baseline,
      otherDomain,
      otherContext,
      nextGeneration,
      firstBoundary,
      secondBoundary,
    ]) {
      secret.fill(0);
    }
  });

  it('derives the same material after reopening the persisted local key', () => {
    const first = getSecretStore().deriveSecret('application-secret', {
      environment: 'production',
      generation: '1',
      key: 'SESSION_SECRET',
      project: 'hypervibe',
    });

    SecretStore.resetInstance();
    const afterRestart = getSecretStore().deriveSecret('application-secret', {
      environment: 'production',
      generation: '1',
      key: 'SESSION_SECRET',
      project: 'hypervibe',
    });

    expect(afterRestart).toEqual(first);
    first.fill(0);
    afterRestart.fill(0);
  });
});
