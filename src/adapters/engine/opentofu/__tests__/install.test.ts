import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enginePluginCacheDir } from '../install.js';
import { verifyEngineVersion } from '../runner.js';
import { OPENTOFU_VERSION } from '../versions.js';
import { encryptionEnvironment } from '../workspace.js';

describe('OpenTofu install paths', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses HYPERVIBE_TOFU_PLUGIN_CACHE_DIR when set and falls back to engineHome/plugins otherwise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-tofu-cache-test-'));
    try {
      const override = path.join(dir, 'shared-plugins');
      vi.stubEnv('HYPERVIBE_TOFU_PLUGIN_CACHE_DIR', override);
      expect(enginePluginCacheDir()).toBe(override);
      expect(fs.existsSync(override)).toBe(true);

      vi.stubEnv('HYPERVIBE_TOFU_PLUGIN_CACHE_DIR', '');
      vi.stubEnv('HYPERVIBE_DATA_DIR', dir);
      expect(enginePluginCacheDir()).toBe(path.join(dir, 'engine', 'plugins'));
      expect(fs.existsSync(path.join(dir, 'engine', 'plugins'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps production PBKDF2 defaults unless HYPERVIBE_TEST_FAST_PBKDF2=1 is set', () => {
    const passphrase = 'a'.repeat(43);
    vi.stubEnv('HYPERVIBE_TEST_FAST_PBKDF2', '');
    const prod = encryptionEnvironment(passphrase).TF_ENCRYPTION!;
    expect(prod).toContain(`key_provider "pbkdf2" "hypervibe" { passphrase = "${passphrase}" }`);
    expect(prod).not.toContain('iterations');

    vi.stubEnv('HYPERVIBE_TEST_FAST_PBKDF2', '1');
    const fast = encryptionEnvironment(passphrase).TF_ENCRYPTION!;
    expect(fast).toContain('iterations = 200000');
    expect(fast).toContain('hash_function = "sha256"');
    expect(fast).toContain('enforced = true');
  });

  it('caches verified engine binaries by file fingerprint and re-verifies when replaced', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-tofu-version-cache-'));
    try {
      const counter = path.join(dir, 'calls');
      const binary = path.join(dir, 'tofu');
      fs.writeFileSync(
        binary,
        `#!/bin/sh\necho x >> ${JSON.stringify(counter)}\necho '{"terraform_version":"${OPENTOFU_VERSION}"}'\n`,
        { mode: 0o755 }
      );
      expect(await verifyEngineVersion(binary, dir)).toEqual({ ok: true });
      expect(await verifyEngineVersion(binary, dir)).toEqual({ ok: true });
      expect(fs.readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);

      // Replacing the binary changes its inode/size/mtime and forces re-verification.
      const replacement = path.join(dir, 'tofu-new');
      fs.writeFileSync(
        replacement,
        `#!/bin/sh\necho x >> ${JSON.stringify(counter)}\necho '{"terraform_version":"0.0.1"}'\n`,
        { mode: 0o755 }
      );
      fs.renameSync(replacement, binary);
      const result = await verifyEngineVersion(binary, dir);
      expect(result.ok).toBe(false);
      expect(fs.readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
