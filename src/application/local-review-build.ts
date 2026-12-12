import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));

/**
 * Names the build currently on disk: where it is installed and when each file was last built.
 * Computed fresh so a long-lived MCP process sees an in-place rebuild instead of fighting a
 * newly spawned review daemon running the updated build. Each running daemon freezes its own
 * startup build once in `startLocalReviewServer`.
 */
export function localReviewBuild(root = defaultRoot): string {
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
