import { existsSync } from 'node:fs';
import { parseEnvFile } from '../../utils/env-parser.js';

/**
 * Which of the wanted keys already hold a value in local env files, as references a plan can use.
 * Files are tried in order and the first one with a non-empty value wins. Only the key names and
 * file paths are returned; values never leave this function.
 */
export function localSecretRefs(keys: readonly string[], files: readonly string[]): { refs: Record<string, string>; shared: string[] } {
  const refs: Record<string, string> = {};
  const shared: string[] = [];
  files.forEach((file, index) => {
    if (!existsSync(file)) return;
    let values: Record<string, string>;
    try { values = parseEnvFile(file); } catch { return; }
    for (const key of keys) {
      if (refs[key] || !values[key]?.trim()) continue;
      refs[key] = `dotenv:${file}#${key}`;
      if (index > 0) shared.push(key);
    }
  });
  return { refs, shared };
}
