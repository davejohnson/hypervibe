import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enginePluginCacheDir } from '../install.js';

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
});
