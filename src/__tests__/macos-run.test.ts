import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it.each(['success', 'wrong branch', 'conflicting edit', 'failed build', 'invalid copy', 'other copy running'])(
  'pulls main and replaces only a verified local Mac build (%s)', (scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'hypervibe local run '));
    try {
      const source = join(root, 'source');
      const checkout = join(root, 'checkout');
      const installed = join(root, 'Applications/Hypervibe.app');
      const bin = join(root, 'bin');
      for (const dir of [bin, join(source, 'scripts')]) mkdirSync(dir, { recursive: true });
      const executable = (name: string, body: string) =>
        writeFileSync(join(bin, name), '#!/bin/bash\nset -eu\n' + body + '\n', { mode: 0o755 });
      const git = (cwd: string, ...args: string[]) => execFileSync('git', [
        '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', ...args,
      ], { cwd, encoding: 'utf8' });
      const firstInstall = scenario === 'other copy running';
      if (!firstInstall) {
        mkdirSync(installed, { recursive: true });
        writeFileSync(join(installed, 'version'), 'old');
      }
      executable('uname', 'if [ "$1" = -s ]; then echo Darwin; else echo arm64; fi');
      executable('uuidgen', 'echo test-id');
      executable('ditto', '[[ "$2" == "$HOME"/Applications/* ]] && cp -R "$1" "$2"');
      executable('codesign', '[ "$SCENARIO" != "invalid copy" ]');
      executable('plutil', 'echo 1.2.3');
      executable('swift', `
        cat >/dev/null
        [ "$SCENARIO" != "other copy running" ] || exit 1
        touch "$HOME/asked-to-quit"
        echo 123
      `);
      executable('open', 'touch "$HOME/launched"');
      executable('updater', `
        [ "$1" = 123 ] && [ "$2" = "$HOME/Applications/Hypervibe.app" ] && [ "$4" = 1.2.3 ] || exit 1
        cp "$3/version" "$2/version"
        touch "$HOME/launched"
      `);
      git(source, 'init', '-q', '-b', 'main');
      copyFileSync(new URL('../../scripts/run-macos.sh', import.meta.url), join(source, 'scripts/run-macos.sh'));
      const core = 'apps/macos/Sources/HypervibeCompanionCore';
      mkdirSync(join(source, core), { recursive: true });
      copyFileSync(new URL('../../' + core + '/CompanionInstanceLock.swift', import.meta.url),
        join(source, core, 'CompanionInstanceLock.swift'));
      writeFileSync(join(source, 'version'), 'old');
      git(source, 'add', '.');
      git(source, 'commit', '-qm', 'base');
      git(root, 'clone', '-q', source, checkout);

      // Only the incoming commit has a builder. A skipped pull cannot succeed.
      executable('../source/scripts/build-macos-installer.sh', `
        touch "$HOME/built"
        [ "$1" = --app-only ]
        [ "$SCENARIO" != "failed build" ] || exit 42
        app="$OUTPUT_DIR/work-arm64/Hypervibe.app"
        mkdir -p "$app/Contents/MacOS"
        cp version "$app/version"
        cp "$HOME/bin/updater" "$app/Contents/MacOS/hypervibe-updater"
      `);
      writeFileSync(join(source, 'version'), 'new');
      git(source, 'add', '.');
      git(source, 'commit', '-qm', 'update');
      if (scenario === 'wrong branch') git(checkout, 'switch', '-qc', 'feature');
      if (scenario === 'conflicting edit') writeFileSync(join(checkout, 'version'), 'mine');
      const result = spawnSync(join(checkout, 'scripts/run-macos.sh'), {
        cwd: root, encoding: 'utf8', timeout: 10_000,
        env: { PATH: bin + ':' + process.env.PATH, HOME: root, SCENARIO: scenario },
      });
      expect(result.error).toBeUndefined();
      const success = scenario === 'success';
      expect(result.status === 0, result.stderr || result.stdout).toBe(success);
      expect(existsSync(join(root, 'built'))).toBe(!['wrong branch', 'conflicting edit'].includes(scenario));
      expect(existsSync(join(root, 'asked-to-quit'))).toBe(success);
      expect(existsSync(join(root, 'launched'))).toBe(success);
      if (firstInstall) expect(existsSync(installed)).toBe(false);
      else expect(readFileSync(join(installed, 'version'), 'utf8')).toBe(success ? 'new' : 'old');
      expect(existsSync(join(root, 'Applications/.Hypervibe-update-test-id.app'))).toBe(false);
      if (scenario === 'conflicting edit') expect(readFileSync(join(checkout, 'version'), 'utf8')).toBe('mine');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
