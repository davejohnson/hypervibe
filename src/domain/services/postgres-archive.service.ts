import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, realpath, rm, stat, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { archiveName } from '../plan/database-import.contract.js';

export class ArchiveError extends Error {}
type Archive = { fileName: string; sha256: string; bytes: number };

async function inspect(file: string, copy?: FileHandle): Promise<Archive> {
  const fileName = archiveName.safeParse(path.basename(file));
  if (!path.isAbsolute(file) || !fileName.success) throw new ArchiveError('Select a local PostgreSQL .dump file by its full path.');
  const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size < 16) throw new ArchiveError('Select a regular PostgreSQL backup file.');
    const header = Buffer.alloc(11);
    await input.read(header, 0, header.length, 0);
    // Format byte follows magic, version, integer width and offset width for current pg_dump archives.
    if (header.toString('hex', 0, 5) !== '5047444d50' || header[5] !== 1 || header[10] !== 1) {
      throw new ArchiveError('Use a PostgreSQL custom-format backup made with pg_dump -Fc.');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of input.createReadStream({ start: 0, end: stat.size - 1, autoClose: false })) {
      bytes += chunk.length;
      hash.update(chunk);
      if (copy) await copy.writeFile(chunk);
    }
    if (stat.size !== bytes || (await input.stat()).size !== bytes) throw new ArchiveError('The backup changed while it was being read.');
    return { fileName: fileName.data, sha256: hash.digest('hex'), bytes };
  } finally { await input.close(); }
}

export async function inspectArchive(file: string) {
  return inspect(file);
}

// The restore child receives the app password. Never resolve an executable through a project's PATH.
async function restoreTool(targetMajor: number) {
  let selected: { path: string; major: number } | undefined;
  const candidates = process.platform === 'darwin'
    ? ['/opt/homebrew/bin/pg_restore', '/usr/local/bin/pg_restore', '/Applications/Postgres.app/Contents/Versions/latest/bin/pg_restore']
    : ['/usr/bin/pg_restore', '/usr/local/bin/pg_restore'];
  for (const candidate of candidates) {
    try {
      const tool = await realpath(candidate);
      if (!/^\/(?:opt\/homebrew|usr\/(?:local|share\/postgresql-common|lib\/postgresql|bin)|Applications\/Postgres\.app)\//.test(tool)
        || !['pg_restore', 'pg_wrapper'].includes(path.basename(tool))) continue;
      const info = await stat(tool);
      if (info.isFile() && (info.uid === 0 || info.uid === process.getuid?.()) && !(info.mode & 0o022) && (info.mode & 0o111)) {
        // Debian's pg_wrapper selects the client from argv[0].
        const binary = path.basename(tool) === 'pg_wrapper' ? candidate : tool;
        const { stdout } = await promisify(execFile)(binary, ['--version'], { env: toolEnvironment, timeout: 5_000 });
        const major = Number(/^pg_restore \(PostgreSQL\) (\d+)\./.exec(stdout)?.[1]);
        if (major <= targetMajor && major > (selected?.major ?? 0)) selected = { path: binary, major };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (selected) return selected.path;
  throw new ArchiveError('Install compatible PostgreSQL client tools in a standard system location before importing.');
}

type PreparedArchive = { fd: number; tool: string; tables: number };
const toolEnvironment = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

async function tableCount(tool: string, fd: number) {
  const child = spawn(tool, ['--format=custom', '--list'], { stdio: [fd, 'pipe', 'ignore'], timeout: 60_000, env: toolEnvironment });
  let listing = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    if (listing.length > 8_000_000) child.kill();
    else listing += chunk;
  });
  const [code] = await once(child, 'close');
  // pg_class (1259) identifies table definitions, excluding TABLE DATA and TABLE ATTACH.
  const tables = listing.match(/^\d+; 1259 \d+ TABLE /gm)?.length;
  if (code !== 0 || !tables || listing.length > 8_000_000) throw new ArchiveError('A readable PostgreSQL backup containing application tables is required.');
  return tables;
}

/** Only the reviewed byte stream reaches pg_restore, even if the original path is replaced. */
export async function withReviewedArchive<T>(file: string, expected: Archive & { version: number }, work: (archive: PreparedArchive) => Promise<T>) {
  const tool = await restoreTool(expected.version);
  const directory = await mkdtemp(path.join(tmpdir(), 'hv-import-'));
  const snapshot = path.join(directory, 'input');
  const handles: FileHandle[] = [];
  try {
    const writer = await open(snapshot, 'wx', 0o600);
    handles.push(writer);
    const reader = await open(snapshot, 'r');
    handles.push(reader);
    const list = await open(snapshot, 'r');
    handles.push(list);
    await unlink(snapshot);
    const actual = await inspect(file, writer);
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes || actual.fileName !== expected.fileName) {
      throw new ArchiveError('The backup changed after review. No import was started.');
    }
    return await work({ fd: reader.fd, tool, tables: await tableCount(tool, list.fd) });
  } finally {
    try { await Promise.all(handles.map(handle => handle.close())); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

export interface PrivatePostgresTarget { host: string; user: string; password: string; database: string; port: number }

export async function restoreArchive({ tool, fd }: PreparedArchive, target: PrivatePostgresTarget) {
  if (!path.isAbsolute(target.host) || !/^[a-z][a-z0-9_]*$/.test(target.database)) throw new ArchiveError('Expected a private database socket.');
  const child = spawn(tool, ['--format=custom', '--single-transaction', '--exit-on-error', '--no-owner',
    '--no-privileges', '--no-tablespaces', '--no-security-labels', '--no-publications', '--no-subscriptions',
    '--dbname=' + target.database], {
    stdio: [fd, 'ignore', 'ignore'], timeout: 4 * 60 * 60 * 1000,
    env: { ...toolEnvironment, PGHOST: target.host, PGPORT: String(target.port), PGUSER: target.user,
      PGDATABASE: target.database, PGPASSWORD: target.password, PGCONNECT_TIMEOUT: '20', PGSSLMODE: 'disable' },
  });
  const [code] = await once(child, 'close');
  if (code !== 0) throw new ArchiveError('PostgreSQL did not confirm the import. Inspect the database before retrying.');
}
