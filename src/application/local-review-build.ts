import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
let startupBuild: string | undefined;

/**
 * Computes the build hash currently on disk without caching: where Hypervibe is
 * installed and when each file was last built.
 */
export function currentDiskReviewBuild(root = defaultRoot): string {
  const hash = createHash('sha256').update(root);
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(file); continue; }
      if (!entry.isFile()) continue;
      const stat = fs.statSync(file);
      hash.update(JSON.stringify([path.relative(root, file), stat.size, stat.mtimeMs]));
    }
  };
  walk(root);
  return hash.digest('hex').slice(0, 32);
}

/**
 * Names the code this process loaded when it started. Cached for the process
 * lifetime so the review daemon and calling process stay on the same build;
 * compare with `currentDiskReviewBuild()` to detect an in-place rebuild.
 */
export function localReviewBuild(): string {
  return startupBuild ??= currentDiskReviewBuild();
}
