import { availableParallelism } from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

// The few files that build real images, pack and install the package or run
// OpenTofu take most of the test time. CI runs them in their own jobs beside
// the rest (HYPERVIBE_TEST_GROUP=fast). They are in two lists of about equal
// running time so two jobs can share them (heavy-1, heavy-2); "heavy" runs both.
// A plain `npm test` runs everything. A file missing from these lists, or
// renamed, simply runs with the fast group, so nothing can be skipped by mistake.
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
  ],
  'heavy-2': [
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
const group = process.env.HYPERVIBE_TEST_GROUP;
if (group && group !== 'fast' && group !== 'heavy' && !(group in heavyGroups)) {
  throw new Error('HYPERVIBE_TEST_GROUP must be "fast", "heavy", "heavy-1" or "heavy-2".');
}
const selectedHeavy = group && group in heavyGroups ? heavyGroups[group as keyof typeof heavyGroups] : group === 'heavy' ? heavyTests : undefined;

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['src/test/setup.ts'],
    globalSetup: ['scripts/build-bucket-workers.mjs', 'src/test/opentofu-cache-setup.ts'],
    include: selectedHeavy ?? ['src/**/*.test.ts', 'test/**/*.test.ts'],
    exclude: group === 'fast' ? [...configDefaults.exclude, ...heavyTests] : configDefaults.exclude,
    // Keep passing tests quiet while retaining failures, logs, and CI annotations.
    reporters: process.env.GITHUB_ACTIONS === 'true' ? ['minimal', 'github-actions', './src/test/slowest-reporter.ts'] : ['minimal'],
    // Isolated processes keep cwd, environment, and module state separate.
    // Bound concurrency because heavy files spawn compilers and OpenTofu processes;
    // fast unit/application tests scale cleanly to more local cores.
    pool: 'forks',
    isolate: true,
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
