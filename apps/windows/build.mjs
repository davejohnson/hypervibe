// Build an unsigned portable Windows preview from a checkout with npm ci completed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { makeZip, packageExtension } from './extension.mjs';
import { checkExtension } from './check-extension.mjs';

const root = resolve(import.meta.dirname, '../..');
const windows = process.platform === 'win32';
const major = readFileSync(join(root, '.node-version'), 'utf8').trim();
if (!process.versions.node.startsWith(major + '.')) throw new Error('Build with Node ' + major);
const output = join(root, 'build/windows');
mkdirSync(output, { recursive: true });
const work = mkdtempSync(join(output, 'stage-'));
const app = join(work, 'Hypervibe');
const server = join(app, 'server');
const version = process.version;
const archive = `node-${version}-win-x64`;

async function download(file) {
  const response = await fetch(`https://nodejs.org/dist/${version}/${file}`, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Cannot download ${file} (HTTP ${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

try {
  mkdirSync(server, { recursive: true });
  const sums = (await download('SHASUMS256.txt')).toString().split('\n');
  const file = archive + '.zip';
  const expected = sums.find(line => line.trim().split(/\s+/)[1] === file)?.split(' ')[0];
  if (!expected) throw new Error('No published checksum for ' + file);
  const zip = await download(file);
  if (createHash('sha256').update(zip).digest('hex') !== expected) throw new Error('Invalid Node archive checksum');
  writeFileSync(join(work, file), zip);
  const entries = [archive + '/node.exe', archive + '/LICENSE'];
  if (windows) execFileSync('tar.exe', ['-xf', file, ...entries], { cwd: work });
  else execFileSync('unzip', ['-q', file, ...entries], { cwd: work });
  renameSync(join(work, archive, 'node.exe'), join(app, 'node.exe'));
  renameSync(join(work, archive, 'LICENSE'), join(app, 'Node-LICENSE'));
  cpSync(join(root, 'LICENSE'), join(app, 'LICENSE'));

  for (const name of ['package.json', 'package-lock.json']) cpSync(join(root, name), join(work, name));
  execFileSync('npm', ['ci', '--os=win32', '--cpu=x64', '--omit=dev', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund'],
    { cwd: work, stdio: 'inherit', shell: windows });
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json', '--outDir', join(work, 'dist')],
    { cwd: root, stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/copy-macos-runtime.mjs', work, server, 'win32-x64'], { cwd: root });
  cpSync(join(root, 'package.json'), join(server, 'package.json'));
  cpSync(join(root, 'templates'), join(server, 'templates'), { recursive: true });
  packageExtension(app);
  const go = { cwd: import.meta.dirname, env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' } };
  execFileSync('go', ['build', '-mod=readonly', '-trimpath', '-ldflags=-s -w -H=windowsgui', '-o', join(app, 'Hypervibe.exe'), '.'],
    { ...go, stdio: 'inherit' });
  const licenses = join(app, 'licenses');
  mkdirSync(licenses);
  const goRoot = execFileSync('go', ['env', 'GOROOT'], go).toString().trim();
  // Homebrew puts the license next to its libexec directory.
  const goLicense = basename(goRoot) === 'libexec' && !existsSync(join(goRoot, 'LICENSE'))
    ? join(goRoot, '../LICENSE') : join(goRoot, 'LICENSE');
  cpSync(goLicense, join(licenses, 'Go.txt'));
  const modules = execFileSync('go', ['list', '-deps', '-f', '{{if and .Module (not .Module.Main)}}{{.Module.Path}}|{{.Module.Dir}}{{end}}', '.'], go);
  for (const line of new Set(modules.toString().trim().split(/\r?\n/))) {
    const [module, dir] = line.split('|');
    cpSync(join(dir, 'LICENSE'), join(licenses, module.replaceAll('/', '-') + '.txt'));
  }

  const name = 'Hypervibe-windows-x64.zip';
  makeZip(work, name, ['Hypervibe']);

  // Extract outside the checkout so a missing package cannot resolve from the developer's install.
  const test = mkdtempSync(join(tmpdir(), 'hypervibe-win-'));
  try {
    const zipPath = join(work, name);
    function extract(file, cwd) {
      if (windows) execFileSync('tar.exe', ['-xf', file], { cwd });
      else execFileSync('unzip', ['-q', file], { cwd });
    }
    extract(zipPath, test);
    const extension = join(test, 'Claude Extensions', 'Hypervibe');
    mkdirSync(extension, { recursive: true });
    extract(join(test, 'Hypervibe/Hypervibe.mcpb'), extension);
    const cwd = join(test, 'Hypervibe/server');
    if (!windows) {
      // Only the disposable smoke copy needs the host's native libraries.
      for (const pkg of ['better-sqlite3', 'sodium-native']) {
        const dir = join('node_modules', pkg, 'prebuilds');
        cpSync(join(work, dir), join(cwd, dir), { recursive: true });
        cpSync(join(work, dir), join(extension, 'server', dir), { recursive: true });
      }
    }
    const node = windows ? join(test, 'Hypervibe/node.exe') : process.execPath;
    execFileSync(node, ['-e', "new (require('better-sqlite3'))(':memory:').close(); require('sodium-native')"], { cwd });
    execFileSync(node, ['dist/index.js', '--help'], { cwd });
    await checkExtension(extension, test);
  } finally {
    rmSync(test, { recursive: true, force: true });
  }
  renameSync(join(work, name), join(output, name));
  console.log('Created ' + join(output, name));
} finally {
  rmSync(work, { recursive: true, force: true });
}
