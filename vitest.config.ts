import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';

// The few files that build real images, pack and install the package, run a
// full PostgreSQL fault-injection matrix or run OpenTofu take most of the test
// time. CI runs them in their own jobs beside the rest (HYPERVIBE_TEST_GROUP=fast).
// They are in two lists of about equal running time so two jobs can share them
// (heavy-1, heavy-2); "heavy" runs both. A plain `npm test` runs everything.
// A file missing from these lists, or renamed, simply runs with the fast group,
// so nothing can be skipped by mistake.
const heavyGroups = {
  'heavy-1': [
    'src/adapters/engine/opentofu/__tests__/opentofu.engine.live.lifecycle.test.ts',
    'src/adapters/engine/opentofu/__tests__/opentofu.engine.live.state-race.test.ts',
    'src/adapters/engine/opentofu/__tests__/turnstile-widget.test.ts',
    'src/adapters/engine/opentofu/__tests__/database-backup-preservation.test.ts',
    'src/__tests__/packaged-mcp.test.ts',
    'src/adapters/engine/opentofu/__tests__/engine-ci-config.test.ts',
    'src/adapters/engine/opentofu/__tests__/build-token-config.test.ts',
    'src/adapters/engine/opentofu/__tests__/cloud-run-scaling-plan.test.ts',
    'src/adapters/engine/opentofu/__tests__/cloud-run-gpu-plugin-plan.test.ts',
  ],
  'heavy-2': [
    'src/adapters/providers/database/__tests__/tenant-database.postgres.test.ts',
    'src/adapters/engine/opentofu/__tests__/opentofu.engine.live.state-handoff.test.ts',
    'src/adapters/engine/opentofu/__tests__/recaptcha-key.test.ts',
    'src/adapters/engine/opentofu/__tests__/email-routing.test.ts',
    'src/adapters/engine/opentofu/__tests__/opentofu.engine.live.validation.test.ts',
    'src/adapters/dns/tofu/__tests__/dns-provider-validation.test.ts',
    'src/adapters/engine/opentofu/__tests__/project-store-providers.test.ts',
    'src/__tests__/macos-package-smoke.test.ts',
    'src/interfaces/cli/__tests__/install.test.ts',
  ],
};
const heavyTests = Object.values(heavyGroups).flat();
const heavySet = new Set(heavyTests);
const group = process.env.HYPERVIBE_TEST_GROUP;
if (group && group !== 'fast' && group !== 'heavy' && !(group in heavyGroups)) {
  throw new Error('HYPERVIBE_TEST_GROUP must be "fast", "heavy", "heavy-1" or "heavy-2".');
}
const selectedHeavy = group && group in heavyGroups ? heavyGroups[group as keyof typeof heavyGroups] : group === 'heavy' ? heavyTests : undefined;

// Files that mutate module mocks, cwd, global registries, process.env directly,
// or leave singleton DB/secret stores unreset run with isolate: true. Clean
// files share a worker's module cache (isolate: false) to avoid re-importing
// Zod and ~20 cloud SDKs hundreds of times per shard.
const MUTATES_GLOBAL_STATE = /\b(?:vi\.(?:mock|doMock|resetModules)|process\.chdir|providerRegistry\.register|devopsProviderRegistry\.register|secretManagerRegistry\.register|registerBuiltinCloudflareIntegration|registerBuiltinSendGridIntegration|registerImperativeFixtureProvider|registerPlugin|registerAppStorePluginForTest|registerCloudflarePluginForTest|registerSendGridPluginForTest|registerStripePluginForTest|loadConfiguredPlugins|installPlugin)\s*\(|\bprocess\.env\.[A-Z0-9_]+\s*=|delete\s+process\.env\./;
const USES_SINGLETON_STORE = /\b(?:SqliteAdapter|initializeDatabase|getSecretStore|SecretStore)\b/;
// Unit tests that intentionally assert behavior when built-in provider and
// secret-manager adapters have not been registered into the global registries.
const REQUIRES_EMPTY_REGISTRIES = new Set([
  'src/domain/services/__tests__/cache-plan.service.test.ts',
  'src/domain/services/__tests__/secret.resolver.test.ts',
  'src/domain/services/__tests__/storage-plan.service.test.ts',
]);

function collectTestFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTestFiles(full, out);
    else if (entry.name.endsWith('.test.ts')) out.push(full.split(path.sep).join('/'));
  }
  return out;
}

function splitByIsolation(files: string[]): { shared: string[]; isolated: string[] } {
  const shared: string[] = [];
  const isolated: string[] = [];
  for (const file of files) {
    if (heavySet.has(file) || REQUIRES_EMPTY_REGISTRIES.has(file)) {
      isolated.push(file);
      continue;
    }
    const source = fs.readFileSync(file, 'utf8');
    const needsIsolation = MUTATES_GLOBAL_STATE.test(source)
      || (USES_SINGLETON_STORE.test(source) && !source.includes('resetInstance'));
    if (needsIsolation) isolated.push(file);
    else shared.push(file);
  }
  return { shared, isolated };
}

const projects = selectedHeavy
  ? undefined
  : (() => {
      const all = [...collectTestFiles('src'), ...collectTestFiles('test'), ...collectTestFiles('plugins')].sort();
      const eligible = group === 'fast' ? all.filter((file) => !heavySet.has(file)) : all;
      const { shared, isolated } = splitByIsolation(eligible);
      return [
        ...(shared.length
          ? [{ extends: true as const, test: { name: 'shared', include: shared, isolate: false, setupFiles: ['src/test/setup.ts', 'src/test/shared-setup.ts'] } }]
          : []),
        ...(isolated.length ? [{ extends: true as const, test: { name: 'isolated', include: isolated, isolate: true } }] : []),
      ];
    })();

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['src/test/setup.ts'],
    globalSetup: ['scripts/build-bucket-workers.mjs', 'scripts/build-plugins.mjs', 'src/test/opentofu-cache-setup.ts'],
    ...(projects
      ? { projects }
      : {
          include: selectedHeavy ?? ['src/**/*.test.ts', 'test/**/*.test.ts', 'plugins/**/*.test.ts'],
          exclude: group === 'fast' ? [...configDefaults.exclude, ...heavyTests] : configDefaults.exclude,
          isolate: true,
        }),
    // Keep passing tests quiet while retaining failures, logs, and CI annotations.
    reporters: process.env.GITHUB_ACTIONS === 'true' ? ['minimal', 'github-actions', './src/test/slowest-reporter.ts'] : ['minimal'],
    // Bound concurrency because heavy files spawn compilers and OpenTofu processes;
    // fast unit/application tests scale cleanly to more local cores.
    pool: 'forks',
    fileParallelism: true,
    maxWorkers: Math.min(group === 'fast' ? 8 : 4, availableParallelism()),
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/index.ts'],
    },
    testTimeout: 10000,
  },
});
