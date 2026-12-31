import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const buildPluginsUrl = new URL('../../scripts/build-plugins.mjs', import.meta.url).href;
const pluginsReleaseUrl = new URL('../../scripts/plugins-release.mjs', import.meta.url).href;
const releaseWorkflowPath = path.resolve(process.cwd(), '.github/workflows/release.yml');

interface PluginsReleaseModule {
  listPluginDirectories: (repoRoot?: string) => string[];
  validatePluginManifest: (pluginDirName: string, manifest: Record<string, unknown>) => void;
  parseNpmViewStatus: (
    result: { status: number | null; signal?: string | null; stdout?: string; stderr?: string },
    expectedVersion: string
  ) => { status: 'published'; gitHead?: string; tarball?: string; integrity?: string } | { status: 'unpublished' };
  assertPublishedPluginUnchanged: (
    pluginDirName: string,
    spec: string,
    publishedGitHead: string | undefined,
    repoRoot?: string
  ) => void;
  compareDirectoriesByteForByte: (
    localDir: string,
    packedPaths: string[],
    extractedPackageDir: string,
    spec: string,
    pluginDirName: string
  ) => void;
}

describe('first-party plugin release pipeline', () => {
  it('keeps FIRST_PARTY_PLUGINS in sync with plugins/ packages on disk', async () => {
    const { FIRST_PARTY_PLUGINS } = (await import(buildPluginsUrl)) as { FIRST_PARTY_PLUGINS: string[] };
    const { listPluginDirectories } = (await import(pluginsReleaseUrl)) as PluginsReleaseModule;
    expect(listPluginDirectories()).toEqual([...FIRST_PARTY_PLUGINS].sort());
  });

  it('enforces exact plugin package identity, semver, provenance repo, and public access', async () => {
    const { validatePluginManifest } = (await import(pluginsReleaseUrl)) as PluginsReleaseModule;
    const valid = {
      name: '@hypervibe/plugin-stripe',
      version: '0.1.0',
      repository: {
        type: 'git',
        url: 'git+https://github.com/davejohnson/hypervibe.git',
        directory: 'plugins/stripe',
      },
      publishConfig: {
        access: 'public',
        registry: 'https://registry.npmjs.org',
      },
    };
    expect(() => validatePluginManifest('stripe', valid)).not.toThrow();
    expect(() => validatePluginManifest('stripe', { ...valid, name: '@hypervibe/plugin-testmail' })).toThrow(/@hypervibe\/plugin-stripe/);
    expect(() => validatePluginManifest('stripe', { ...valid, name: 'plugin-stripe' })).toThrow(/@hypervibe\/plugin-stripe/);
    expect(() => validatePluginManifest('stripe', { ...valid, version: '0.1.0-beta.1' })).toThrow(/stable semver/);
    expect(() => validatePluginManifest('stripe', { ...valid, repository: { ...valid.repository, directory: 'plugins/other' } })).toThrow(/provenance/);
    expect(() => validatePluginManifest('stripe', { ...valid, publishConfig: { access: 'restricted' } })).toThrow(/publishConfig/);
  });

  it('distinguishes published metadata, confirmed E404 absence, and non-404/interrupted failures', async () => {
    const { parseNpmViewStatus } = (await import(pluginsReleaseUrl)) as PluginsReleaseModule;
    const sha = 'a'.repeat(40);
    expect(parseNpmViewStatus({ status: 0, stdout: JSON.stringify({ version: '0.1.0', gitHead: sha }), stderr: '' }, '0.1.0'))
      .toEqual({ status: 'published', gitHead: sha });
    expect(parseNpmViewStatus({ status: 1, stdout: JSON.stringify({ error: { code: 'E404', summary: 'Not found' } }), stderr: '' }, '0.1.0'))
      .toEqual({ status: 'unpublished' });
    expect(parseNpmViewStatus({ status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' }, '0.1.0'))
      .toEqual({ status: 'unpublished' });

    // Structured or plain E503 containing "404 Not Found" in prose must NOT be treated as unpublished.
    expect(() => parseNpmViewStatus({
      status: 1,
      stdout: JSON.stringify({ error: { code: 'E503', detail: 'upstream 404 Not Found' } }),
      stderr: '',
    }, '0.1.0')).toThrow(/E503/);
    expect(() => parseNpmViewStatus({
      status: 1,
      stdout: '',
      stderr: 'npm error code E503\nnpm error upstream 404 Not Found',
    }, '0.1.0')).toThrow(/Could not verify npm publish state/);
    expect(() => parseNpmViewStatus({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' }, '0.1.0'))
      .toThrow(/interrupted by signal/);
    expect(() => parseNpmViewStatus({ status: 0, stdout: JSON.stringify({ version: '0.2.0' }), stderr: '' }, '0.1.0'))
      .toThrow(/Unexpected npm view/);
  });

  it('blocks skipping an already-published plugin when its directory changed without a version bump', async () => {
    const { assertPublishedPluginUnchanged } = (await import(pluginsReleaseUrl)) as PluginsReleaseModule;
    const repo = mkdtempSync(path.join(tmpdir(), 'hv-plugin-release-git-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
      git('init', '-b', 'main');
      mkdirSync(path.join(repo, 'plugins/stripe/src'), { recursive: true });
      writeFileSync(path.join(repo, 'plugins/stripe/src/index.ts'), 'export const v = 1;\n');
      writeFileSync(path.join(repo, 'README.md'), 'root\n');
      git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'publish 0.1.0');
      const publishedSha = git('rev-parse', 'HEAD');

      // Unrelated core edit does not require bumping the plugin version.
      writeFileSync(path.join(repo, 'README.md'), 'root updated\n');
      git('add', 'README.md');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'core change');
      expect(() => assertPublishedPluginUnchanged('stripe', '@hypervibe/plugin-stripe@0.1.0', publishedSha, repo)).not.toThrow();

      // Missing gitHead metadata fails closed instead of silently skipping.
      expect(() => assertPublishedPluginUnchanged('stripe', '@hypervibe/plugin-stripe@0.1.0', undefined, repo))
        .toThrow(/without gitHead metadata/);

      // Modifying the plugin without bumping its version fails closed.
      writeFileSync(path.join(repo, 'plugins/stripe/src/index.ts'), 'export const v = 2;\n');
      git('add', 'plugins/stripe/src/index.ts');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'plugin bugfix');
      expect(() => assertPublishedPluginUnchanged('stripe', '@hypervibe/plugin-stripe@0.1.0', publishedSha, repo))
        .toThrow(/bump plugins\/stripe\/package\.json version/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps plugin publishing in a separate retryable job after core publish in release.yml', () => {
    const workflow = readFileSync(releaseWorkflowPath, 'utf8');
    expect(workflow).toMatch(/^\s{2}publish-plugins:\n[\s\S]*?needs:\s*\[publish-package\]/m);
    expect(workflow).toMatch(/needs:\s*\[release-mode,\s*publish-package,\s*publish-plugins,/);
  });

  it('compares extracted published tarball files byte-for-byte when gitHead is omitted on subdirectory publishes', async () => {
    const { compareDirectoriesByteForByte, parseNpmViewStatus } = (await import(pluginsReleaseUrl)) as PluginsReleaseModule;
    const tarball = 'https://registry.npmjs.org/@hypervibe/plugin-stripe/-/plugin-stripe-0.1.0.tgz';
    const integrity = 'sha512-abc123==';
    expect(parseNpmViewStatus({
      status: 0,
      stdout: JSON.stringify({ version: '0.1.0', dist: { tarball, integrity } }),
      stderr: '',
    }, '0.1.0')).toEqual({ status: 'published', tarball, integrity });

    const scratch = mkdtempSync(path.join(tmpdir(), 'hv-tarball-parity-'));
    try {
      const localDir = path.join(scratch, 'local');
      const extractedDir = path.join(scratch, 'extracted');
      mkdirSync(path.join(localDir, 'dist'), { recursive: true });
      mkdirSync(path.join(extractedDir, 'dist'), { recursive: true });
      writeFileSync(path.join(localDir, 'package.json'), '{"name":"@hypervibe/plugin-stripe"}\n');
      writeFileSync(path.join(extractedDir, 'package.json'), '{"name":"@hypervibe/plugin-stripe"}\n');
      writeFileSync(path.join(localDir, 'dist/index.js'), 'export const ok = true;\n');
      writeFileSync(path.join(extractedDir, 'dist/index.js'), 'export const ok = true;\n');

      expect(() => compareDirectoriesByteForByte(
        localDir,
        ['package.json', 'dist/index.js'],
        extractedDir,
        '@hypervibe/plugin-stripe@0.1.0',
        'stripe'
      )).not.toThrow();

      // Changed built output fails closed with version-bump guidance.
      writeFileSync(path.join(localDir, 'dist/index.js'), 'export const ok = false;\n');
      expect(() => compareDirectoriesByteForByte(
        localDir,
        ['package.json', 'dist/index.js'],
        extractedDir,
        '@hypervibe/plugin-stripe@0.1.0',
        'stripe'
      )).toThrow(/dist\/index\.js changed.*bump plugins\/stripe\/package\.json version/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
