import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, lstat, mkdtemp, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { observeDailyBucketBackups, readDailyBucketManifest, type DailyBucketArchive } from '../domain/services/daily-bucket-backup.service.js';
import { storedObjectRevisionMatches, type ObjectRecoveryManifest } from '../domain/services/object-recovery-set.service.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { projectField, envField } from '../tools/schemas.js';
import { cloudEngines } from './cloud-engines.js';
import type { CommandRegistrar } from './commands.js';
import type { CommandContext } from './context.js';
import { commandSuccess, HvError } from './results.js';

const fields = {
  project: projectField, env: envField, storageName: z.string().min(1).describe('Application bucket name from the environment spec.'),
  action: z.enum(['list', 'download']).default('list'),
  date: z.iso.date().optional().describe('UTC backup date. Omit to list available dates.'),
  offset: z.number().int().nonnegative().safe().optional().describe('Starting position in the list of files for the selected date.'),
  objectKey: z.string().min(1).max(4096).optional().describe('Exact original file name, including any folder prefix.'),
  outputFile: z.string().min(1).optional().describe('Absolute path for a new file on the computer running Hypervibe. Its directory must already exist.'),
};
type Input = z.infer<z.ZodObject<typeof fields>>;
type Entry = ObjectRecoveryManifest['entries'][number];

async function download(archive: DailyBucketArchive, entry: Entry, outputFile: string) {
  const exists = () => new HvError('VALIDATION', 'A file or folder already exists at outputFile. Choose a new file name.');
  try { await lstat(outputFile); throw exists(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

  // The destination becomes visible only after the complete stream passes verification.
  const temporary = await mkdtemp(join(dirname(outputFile), '.hypervibe-download-'));
  const file = join(temporary, 'file');
  try {
    const object = await archive.archive.get(entry.backupKey, entry.backupRevision);
    const body = object.body instanceof Readable ? object.body : Readable.fromWeb(object.body instanceof Blob ? object.body.stream() : object.body);
    if (object.size !== entry.size || !storedObjectRevisionMatches(entry.backupRevision, object.revision)) {
      body.destroy();
      throw new HvError('PROVIDER_ERROR', 'The archived file changed since this backup completed.');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    const check = new Transform({ transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > entry.size) return done(new Error('The backup exceeded its recorded length.'));
      hash.update(chunk);
      done(null, chunk);
    } });
    await pipeline(body, check, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
    if (bytes !== entry.size || hash.digest('hex') !== entry.sha256) {
      throw new HvError('PROVIDER_ERROR', 'The downloaded bytes differ from this backup. Choose another date or check the archive.');
    }
    await archive.verifyIdentity?.();
    try { await link(file, outputFile); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw exists(); throw error; }
    return { outputFile, bytes, sha256: entry.sha256 };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export async function recoverBackupFile(archive: DailyBucketArchive, input: Input) {
  if (!input.date) {
    const { points } = await observeDailyBucketBackups(archive);
    return { dates: points.map(({ date, objectCount, totalBytes }) => ({ date, objectCount, totalBytes })) };
  }
  const manifest = await readDailyBucketManifest(archive, input.date);
  if (!manifest) throw new HvError('NOT_FOUND', 'This bucket has no retained completed backup on the selected UTC date.');
  if (input.action === 'list') {
    const offset = input.offset ?? 0;
    const files = manifest.entries.slice(offset, offset + 100).map(({ key, size }) => ({ objectKey: key, bytes: size }));
    return { date: input.date, files, ...(offset + files.length < manifest.entries.length && { nextOffset: offset + files.length }) };
  }
  const entry = manifest.entries.find(item => item.key === input.objectKey);
  if (!entry) throw new HvError('NOT_FOUND', 'This backup does not contain the selected objectKey.');
  return { date: input.date, objectKey: entry.key, ...await download(archive, entry, input.outputFile!) };
}

export function registerBackupFile(commands: CommandRegistrar, ctx: CommandContext) {
  commands.register('hv_backup_file', 'List dated file backups for a bucket on Google Cloud, AWS or Azure. Select a date to browse files, then download an original file to a new local path.', fields, async input => {
    if (input.action === 'download' && (!input.date || !input.objectKey || !input.outputFile || !isAbsolute(input.outputFile) || input.offset !== undefined)) {
      throw new HvError('VALIDATION', 'Download needs a date, exact objectKey and absolute outputFile. Use offset only when listing files.');
    }
    if (input.action === 'list' && (input.objectKey || input.outputFile || (input.offset !== undefined && !input.date))) {
      throw new HvError('VALIDATION', 'List takes a bucket and an optional UTC date. Select a date to use offset.');
    }
    const project = ctx.resolveProjectOrThrow({ project: input.project, readOnly: 'existing', bindings: { env: input.env } });
    const environment = ctx.resolveEnvironmentOrThrow(project, input.env);
    const spec = new SpecStore().inspect(project)?.environments[environment.name];
    if (!spec?.storage || !Object.hasOwn(spec.storage, input.storageName)) throw new HvError('NOT_FOUND', 'This environment has no bucket with that name.');
    const engine = cloudEngines.find(candidate => candidate.hostingProvider === spec.hosting.provider);
    if (!engine?.openBucketArchive) throw new HvError('UNSUPPORTED', 'Daily file recovery is unavailable on this cloud.');
    try {
      const archive = await engine.openBucketArchive(ctx, project, environment, spec, input.storageName);
      if (!archive) throw new HvError('PROVIDER_ERROR', 'Hypervibe could not verify the original archive for this bucket. Check the environment’s backup records and cloud connection.');
      try { return commandSuccess(await recoverBackupFile(archive, input)); }
      finally { archive.archive.destroy(); }
    } catch (error) {
      if (error instanceof HvError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (['ENOENT', 'EACCES', 'ENOSPC', 'ENOTDIR', 'EROFS', 'EPERM'].includes(String(code)) && (error as NodeJS.ErrnoException).syscall) {
        throw new HvError('VALIDATION', 'Hypervibe could not save the file. Check the output directory, its permissions and available space.');
      }
      throw new HvError('PROVIDER_ERROR', 'Hypervibe could not verify the selected archive or read its files. Check the cloud connection and retained backup.');
    }
  });
}
