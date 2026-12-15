import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Compare the server and Node on the same runner, without Finder or a signing identity.
process.chdir(join(import.meta.dirname, '../..'));
const work = mkdtempSync(join(tmpdir(), 'hypervibe-image-'));
const before = join(work, 'before');
const after = join(work, 'after');

function compressedSize(source) {
  const input = source + '-layout.dmg';
  const output = source + '.dmg';
  execFileSync('hdiutil', ['create', '-volname', 'Hypervibe', '-srcfolder', source, '-fs', 'HFS+', '-format', 'UDRW', input]);
  if (source === before) {
    execFileSync('hdiutil', ['convert', input, '-format', 'UDZO', '-o', output]);
  } else {
    execFileSync('./scripts/compress-macos-dmg.sh', [input, output]);
  }
  return statSync(output).size;
}

try {
  // Reuse the installed production packages without another network install.
  const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  cpSync('node_modules', join(before, 'node_modules'), {
    recursive: true, verbatimSymlinks: true, filter: path => !packages[path]?.dev,
  });
  cpSync('dist', join(before, 'dist'), { recursive: true });
  execFileSync(process.execPath, ['scripts/copy-macos-runtime.mjs',
    join(before, 'dist'), join(before, 'node_modules'), after, process.platform + '-' + process.arch]);
  const require = createRequire(join(after, 'package.json'));
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
  require('sodium-native');

  for (const dir of [before, after]) cpSync(process.execPath, join(dir, 'node'));
  const previous = compressedSize(before);
  const current = compressedSize(after);
  console.log(`Mac server and Node DMG (${process.arch}): ${previous} -> ${current} bytes`);
  assert.ok(current < previous, 'The packaged runtime should reduce the download');
} finally {
  rmSync(work, { recursive: true, force: true });
}
