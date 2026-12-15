import { cpSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const [stage, server, target] = process.argv.slice(2);
const modules = join(stage, 'node_modules');
const sqlite = join('better-sqlite3', 'prebuilds');
const sodium = join('sodium-native', 'prebuilds');
const sqliteBinary = join(sqlite, target + '.node');
const sodiumBinary = join(sodium, target, 'sodium-native.node');

// TypeScript, source maps and build metadata are never loaded by the packaged server.
const runtimeFile = file => !/\.(?:[cm]?ts|map|tsbuildinfo)$/.test(file);
cpSync(join(stage, 'dist'), join(server, 'dist'), { recursive: true, filter: runtimeFile });
cpSync(modules, join(server, 'node_modules'), {
  recursive: true,
  verbatimSymlinks: true,
  filter(file) {
    const path = relative(modules, file);
    if (path === join('better-sqlite3', 'deps')) return false;
    if (path.startsWith(sqlite + sep)) return path === sqliteBinary;
    if (path.startsWith(sodium + sep)) return path === join(sodium, target) || path === sodiumBinary;
    return runtimeFile(file);
  },
});

// Both add-ons load lazily. Catch a package layout change before signing.
for (const binary of [sqliteBinary, sodiumBinary]) {
  if (!statSync(join(server, 'node_modules', binary)).isFile()) throw new Error('Missing native module ' + binary);
}
