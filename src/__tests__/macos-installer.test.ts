import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';

// Run the installer up to the native Swift build. The offline archive supplies
// the real test runner's Node and npm to an otherwise Node-free shell.
it.each([
  ['absent', 'arm64', 'arm64'],
  ['22.17.1', 'x86_64', 'x64'],
])('builds with bundled Node when host Node is %s on %s', (host, arch, nodeArch) => {
  const root = mkdtempSync(join(tmpdir(), 'hypervibe mac build '));
  try {
    const version = process.versions.node;
    const major = version.split('.')[0];
    const runtime = 'node-v' + version + '-darwin-' + nodeArch;
    const bin = join(root, 'bin');
    const executable = (name: string, script: string) =>
      writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + script + '\n', { mode: 0o755 });
    for (const dir of ['bin', runtime + '/bin', 'scripts', 'src', 'skills', 'templates/managed-ci', 'node_modules']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    for (const tool of ['awk', 'cat', 'cp', 'dirname', 'gzip', 'mkdir', 'rm', 'sh', 'shasum', 'tar', 'tr']) {
      symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v ' + tool], { encoding: 'utf8' }).trim(), join(bin, tool));
    }
    if (host !== 'absent') executable('node', 'echo ' + host);
    executable('uname', 'echo ' + arch);
    executable('swift', 'exit 42');
    symlinkSync(process.execPath, join(root, runtime, 'bin/node'));
    symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v npm'], { encoding: 'utf8' }).trim(), join(root, runtime, 'bin/npm'));
    const archive = runtime + '.tar.gz';
    execFileSync('tar', ['-czf', archive, runtime], { cwd: root });
    const sha = createHash('sha256').update(readFileSync(join(root, archive))).digest('hex');
    writeFileSync(join(root, 'SHASUMS256.txt'), sha + '  ' + archive + '\n');
    writeFileSync(join(root, 'index.tab'), 'version\tdate\nv99.0.0\t2026-01-01\nv' + version + '\t2025-01-01\n');
    executable('curl', `
      while [ "$#" -gt 0 ]; do
        case "$1" in
          https://nodejs.org/dist/index.tab) src=index.tab ;;
          https://nodejs.org/dist/v$VERSION/*) src=\${1##*/} ;;
          --output) shift; out=$1 ;;
        esac
        shift
      done
      cat "$src" > "\${out:-/dev/stdout}"
    `);
    copyFileSync(new URL('../../scripts/build-macos-installer.sh', import.meta.url), join(root, 'scripts/build-macos-installer.sh'));
    const template = 'templates/managed-ci/deployment-admission.mjs';
    copyFileSync(new URL('../../' + template, import.meta.url), join(root, template));
    writeFileSync(join(root, '.node-version'), major);
    writeFileSync(join(root, 'node_modules/untouched'), 'existing');
    writeFileSync(join(root, 'tsconfig.json'), '{}');
    writeFileSync(join(root, 'tsconfig.build.json'), '{}');
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: 'probe', version: '1.0.0', scripts: { build: 'node src/build.mjs' },
    }));
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
    writeFileSync(join(root, 'src/build.mjs'), `
      import '../templates/managed-ci/deployment-admission.mjs';
      import { writeFileSync } from 'node:fs';
      writeFileSync(process.env.RESULT, process.versions.node);
    `);
    const result = spawnSync('/bin/bash', ['scripts/build-macos-installer.sh'], {
      cwd: root, encoding: 'utf8', timeout: 15_000,
      env: { PATH: bin, HOME: root, VERSION: version, RESULT: join(root, 'built'), npm_config_offline: 'true' },
    });
    expect(result.status, result.stderr || result.stdout).toBe(42);
    expect(readFileSync(join(root, 'built'), 'utf8')).toBe(version);
    expect(readFileSync(join(root, 'node_modules/untouched'), 'utf8')).toBe('existing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
