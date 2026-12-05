import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

/**
 * Hypervibe has no default version for software it sets up for an app (src/domain/spec/software-versions.ts):
 * the agent finds the provider's current stable version, and new things follow what the app already runs.
 * This keeps version numbers for that software from coming back into the code. The ones that remain are
 * listed below with why; a new one fails, and a removed one must leave the list so it only shrinks.
 *
 * Pins of Hypervibe's own tools (OpenTofu, its providers, cloud API versions, Node) are a different thing and are not checked.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SOFTWARE = 'postgres|postgresql|redis|valkey|mysql|mariadb|mongo|mongodb';
const patterns = [
  // Image tags: postgres:18-alpine, bitnami/redis:7.4
  new RegExp(`\\b(?:${SOFTWARE})[:@]\\d[\\w.-]*`, 'gi'),
  // Provider version names: POSTGRES_16, REDIS_7_2
  new RegExp(`\\b(?:${SOFTWARE})_\\d+(?:_\\d+)*\\b`, 'gi'),
  // Named numbers: unrecordedCloudSqlMajor = 16, POSTGRES_VERSION = '16'
  new RegExp(`\\b(?!\\w*API)\\w*(?:${SOFTWARE}|sql|aurora|major)\\w* = '?\\d+(?:\\.\\d+)*'?`, 'gi'),
];

const allowed: Record<string, string> = {
  'src/domain/spec/database-defaults.ts: unrecordedCloudSqlMajor = 16': 'What Cloud SQL servers set up before versions were recorded run. Never used for a new server.',
  'src/domain/spec/database-defaults.ts: unrecordedAwsAzureMajor = 17': 'What AWS and Azure servers set up before versions were recorded run. Never used for a new server.',
  'src/domain/spec/database-defaults.ts: sharedServerOldestMajor = 15': 'The oldest PostgreSQL the shared server design works on. A floor, not a default.',
  'src/application/migrate.ts: postgres:18-alpine': 'Tool image for the source data check during a move. Tracked in #1134.',
  'src/adapters/providers/azure/azure-postgres.adapter.ts: POSTGRES_VERSION = \'16\'': 'Older Azure path that predates the engine. Tracked in #1134.',
  'src/domain/spec/cache-defaults.ts: unrecordedMemorystoreRedis = \'7.2\'': 'What Google caches set up before versions were recorded run. Never used for a new cache.',
  'src/adapters/providers/railway/railway.adapter.ts: redis:7.4': 'Fixed Redis image on Railway. Tracked in #1134.',
};

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__' || entry.name === 'test') return [];
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(filename);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts') ? [filename] : [];
  });
}

/** Comments may name versions (links to documentation, observations); only code is checked. */
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\w])\/\/.*$/gm, '$1');

it('adds no version number for software Hypervibe sets up', () => {
  const found = new Set<string>();
  for (const filename of sourceFiles(path.join(root, 'src'))) {
    const file = path.relative(root, filename).split(path.sep).join('/');
    const code = withoutComments(readFileSync(filename, 'utf8'));
    for (const pattern of patterns) for (const match of code.matchAll(pattern)) found.add(`${file}: ${match[0]}`);
  }
  const added = [...found].filter((entry) => !(entry in allowed)).sort();
  expect(added, 'New version numbers for software Hypervibe sets up. Hypervibe has no default versions: use src/domain/spec/software-versions.ts so the agent finds the current stable one.').toEqual([]);
  const gone = Object.keys(allowed).filter((entry) => !found.has(entry)).sort();
  expect(gone, 'These are no longer in the code. Remove them from the list in this test.').toEqual([]);
});
