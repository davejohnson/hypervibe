import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.chdir(join(import.meta.dirname, '../..'));
const work = mkdtempSync(join(tmpdir(), 'hypervibe-image-'));
const server = join(work, 'server');

try {
  execFileSync(process.execPath, ['scripts/copy-macos-runtime.mjs', process.cwd(), server, 'darwin-' + process.arch]);
  const require = createRequire(join(server, 'package.json'));
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
  require('sodium-native');

  // Compare the same compiled server files without compressing a full Node distribution on every PR.
  const layout = join(work, 'layout.dmg');
  const previous = join(work, 'previous.dmg');
  const current = join(work, 'current.dmg');
  execFileSync('hdiutil', ['create', '-volname', 'Hypervibe', '-srcfolder', join(server, 'dist'), '-fs', 'HFS+', '-format', 'UDRW', layout]);
  execFileSync('hdiutil', ['convert', layout, '-format', 'UDZO', '-o', previous]);
  execFileSync('./scripts/compress-macos-dmg.sh', [layout, current]);
  assert.ok(statSync(current).size < statSync(previous).size, 'The compressed image should be smaller than UDZO');
} finally {
  rmSync(work, { recursive: true, force: true });
}
