#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FIRST_PARTY_PLUGINS } from './build-plugins.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_REPO_URL = 'git+https://github.com/davejohnson/hypervibe.git';
const SENSITIVE_FILE_PATTERN = /(?:^|\/)(?:\.env(?:\.|$)|.*\.db$|.*\.secret-key$)/;
const SECRET_VALUE_PATTERN = /sk_live_[a-zA-Z0-9]{10,}|sk_test_[a-zA-Z0-9]{10,}|pk_live_[a-zA-Z0-9]{10,}|pk_test_[a-zA-Z0-9]{10,}|AKIA[A-Z0-9]{16,}|ghp_[a-zA-Z0-9]{30,}|whsec_[a-zA-Z0-9]{10,}/;

export function listPluginDirectories(repoRoot = REPO_ROOT) {
  const pluginsDir = path.join(repoRoot, 'plugins');
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(pluginsDir, entry.name, 'package.json')))
    .map((entry) => entry.name)
    .sort();
}

export function validatePluginManifest(pluginDirName, manifest) {
  const expectedDir = `plugins/${pluginDirName}`;
  const expectedName = `@hypervibe/plugin-${pluginDirName}`;
  if (manifest.name !== expectedName) {
    throw new Error(`${expectedDir}/package.json: name must be "${expectedName}".`);
  }
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    throw new Error(`${expectedDir}/package.json: version must be a stable semver.`);
  }
  if (manifest.repository?.url !== EXPECTED_REPO_URL || manifest.repository?.directory !== expectedDir) {
    throw new Error(`${expectedDir}/package.json: repository must match ${EXPECTED_REPO_URL} (${expectedDir}) for npm provenance.`);
  }
  if (manifest.publishConfig?.access !== 'public') {
    throw new Error(`${expectedDir}/package.json: publishConfig.access must be "public".`);
  }
}

export function parseNpmViewStatus(result, expectedVersion) {
  if (result.signal) {
    throw new Error(`npm view was interrupted by signal ${result.signal}.`);
  }
  const stdout = (result.stdout ?? '').trim();
  const stderr = (result.stderr ?? '').trim();

  if (result.status === 0) {
    if (!stdout) throw new Error('npm view succeeded with empty output.');
    const parsed = JSON.parse(stdout);
    const entry = Array.isArray(parsed)
      ? parsed.find((item) => item === expectedVersion || item?.version === expectedVersion)
      : parsed;
    const version = typeof entry === 'string' ? entry : entry?.version;
    if (version !== expectedVersion) {
      throw new Error(`Unexpected npm view response for version ${expectedVersion}: ${stdout}`);
    }
    const gitHead = typeof entry?.gitHead === 'string' && /^[0-9a-f]{40}$/i.test(entry.gitHead)
      ? entry.gitHead
      : undefined;
    return { status: 'published', ...(gitHead ? { gitHead } : {}) };
  }

  let jsonErrorCode;
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (typeof parsed?.error?.code === 'string') jsonErrorCode = parsed.error.code;
    } catch {
      // Non-JSON stdout falls through to strict code-line check below.
    }
  }
  if (jsonErrorCode !== undefined) {
    if (jsonErrorCode === 'E404') return { status: 'unpublished' };
    throw new Error(`Could not verify npm publish state (${jsonErrorCode}):\n${stdout || stderr}`);
  }

  const combined = [stdout, stderr].filter(Boolean).join('\n');
  const errorCodes = [...combined.matchAll(/^npm (?:ERR!|error) code ([A-Z0-9_]+)$/gm)].map((m) => m[1]);
  if (errorCodes.length > 0 && errorCodes.every((code) => code === 'E404')) {
    return { status: 'unpublished' };
  }
  throw new Error(`Could not verify npm publish state:\n${combined}`);
}

export function assertPublishedPluginUnchanged(pluginDirName, spec, publishedGitHead, repoRoot = REPO_ROOT) {
  const pluginPath = `plugins/${pluginDirName}`;
  if (!publishedGitHead) {
    throw new Error(
      `${spec} is already published on npm without gitHead metadata; bump ${pluginPath}/package.json before releasing.`
    );
  }
  const hasCommit = spawnSync('git', ['cat-file', '-e', `${publishedGitHead}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (hasCommit.status !== 0) {
    throw new Error(
      `${spec} was published from unknown commit ${publishedGitHead}; fetch full git history or bump ${pluginPath}/package.json.`
    );
  }
  const diff = spawnSync('git', ['diff', '--quiet', publishedGitHead, 'HEAD', '--', pluginPath], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (diff.status === 0) return;
  if (diff.status === 1) {
    throw new Error(
      `${pluginPath} changed since ${spec} was published at ${publishedGitHead.slice(0, 8)}; bump ${pluginPath}/package.json version before releasing.`
    );
  }
  throw new Error(`Could not compare ${pluginPath} against ${publishedGitHead}: ${(diff.stderr ?? '').trim()}`);
}

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function buildAndCheckPlugin(pluginDirName, repoRoot = REPO_ROOT) {
  const pluginDir = path.join(repoRoot, 'plugins', pluginDirName);
  const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'package.json'), 'utf8'));
  validatePluginManifest(pluginDirName, manifest);

  const distDir = path.join(pluginDir, 'dist');
  rmSync(distDir, { recursive: true, force: true });
  const tscBin = path.join(repoRoot, 'node_modules/typescript/bin/tsc');
  execFileSync(process.execPath, [tscBin, '-p', path.join(pluginDir, 'tsconfig.json')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  for (const required of ['dist/index.js', 'dist/index.d.ts', 'README.md']) {
    if (!existsSync(path.join(pluginDir, required))) {
      throw new Error(`plugins/${pluginDirName}: missing required package file ${required}.`);
    }
  }

  for (const file of collectFiles(distDir)) {
    const content = readFileSync(file, 'utf8');
    if (SECRET_VALUE_PATTERN.test(content)) {
      throw new Error(`Hardcoded secret pattern found in ${path.relative(repoRoot, file)}.`);
    }
  }

  const packRaw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: pluginDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [packInfo] = JSON.parse(packRaw);
  const packedPaths = (packInfo?.files ?? []).map((entry) => entry.path);
  for (const required of ['package.json', 'README.md', 'dist/index.js', 'dist/index.d.ts']) {
    if (!packedPaths.includes(required)) {
      throw new Error(`plugins/${pluginDirName}: npm pack output is missing ${required}.`);
    }
  }
  const sensitive = packedPaths.filter((filePath) => SENSITIVE_FILE_PATTERN.test(filePath));
  if (sensitive.length > 0) {
    throw new Error(`plugins/${pluginDirName}: sensitive files would be packed: ${sensitive.join(', ')}`);
  }

  return { pluginDir, manifest, fileCount: packedPaths.length };
}

export function runPluginsRelease(mode, repoRoot = REPO_ROOT) {
  if (mode !== '--check' && mode !== '--publish') {
    throw new Error('Usage: node scripts/plugins-release.mjs <--check|--publish>');
  }

  const onDisk = listPluginDirectories(repoRoot);
  const registered = [...FIRST_PARTY_PLUGINS].sort();
  if (JSON.stringify(onDisk) !== JSON.stringify(registered)) {
    throw new Error(
      `FIRST_PARTY_PLUGINS (${registered.join(', ')}) does not match plugins/ directories (${onDisk.join(', ')}).`
    );
  }

  for (const pluginDirName of FIRST_PARTY_PLUGINS) {
    const { pluginDir, manifest, fileCount } = buildAndCheckPlugin(pluginDirName, repoRoot);
    const spec = `${manifest.name}@${manifest.version}`;
    if (mode === '--check') {
      console.log(`OK: ${spec} (${fileCount} packed files)`);
      continue;
    }

    const view = spawnSync('npm', ['view', spec, '--json'], {
      cwd: pluginDir,
      encoding: 'utf8',
    });
    if (view.error) throw view.error;
    const state = parseNpmViewStatus(view, manifest.version);
    if (state.status === 'published') {
      assertPublishedPluginUnchanged(pluginDirName, spec, state.gitHead, repoRoot);
      console.log(`Skipping ${spec} (already published and unchanged since ${state.gitHead.slice(0, 8)}).`);
      continue;
    }

    console.log(`Publishing ${spec}...`);
    execFileSync('npm', ['publish', '--access', 'public', '--provenance'], {
      cwd: pluginDir,
      stdio: 'inherit',
    });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runPluginsRelease(process.argv[2]);
}
