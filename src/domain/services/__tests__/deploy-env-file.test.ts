import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { defaultDeployEnvFilePath, loadDeployEnvFile, valueLooksLocal } from '../deploy-env-file.js';

function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function initRepo(root: string, ignoreRules = '/.env\n/.env.production\n/.env.staging\n'): void {
  execFileSync('git', ['init', '--quiet'], { cwd: root, env: isolatedGitEnv() });
  writeFileSync(path.join(root, '.gitignore'), ignoreRules);
}

describe('deploy-env-file', () => {
  it.each(['runtime', 'all', 'explicit'] as const)('keeps Google login settings out of %s app imports', mode => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-google-env-'));
    try {
      const envFile = path.join(root, 'private.env');
      const keys = ['CLOUDSDK_CONFIG', 'GOOGLE_APPLICATION_CREDENTIALS', 'google_application_credentials'];
      writeFileSync(envFile, [...keys.map(key => key + '=/private/session'), 'APP_VALUE=ok'].join('\n'), { mode: 0o600 });
      const result = loadDeployEnvFile({ envFile, mode, includeKeys: [...keys, 'APP_VALUE'] });
      expect(result?.vars).toEqual({ APP_VALUE: 'ok' });
      expect(result?.skippedKeys).toEqual(expect.arrayContaining(keys));
      expect(JSON.stringify(result)).not.toContain('/private/session');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['runtime', 'all', 'explicit'] as const)('never includes HYPERVIBE_ credentials in %s mode, even when explicitly selected', mode => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-reserved-env-'));
    try {
      const envPath = path.join(root, 'private.env');
      writeFileSync(envPath, 'HYPERVIBE_CUSTOM_SECRET=private-value\nAPP_SECRET=application-value\n', { mode: 0o600 });
      const result = loadDeployEnvFile({ envFile: envPath, mode, includeKeys: ['HYPERVIBE_CUSTOM_SECRET', 'APP_SECRET'] });
      expect(result?.vars).toEqual({ APP_SECRET: 'application-value' });
      expect(result?.skippedKeys).toContain('HYPERVIBE_CUSTOM_SECRET');
      expect(JSON.stringify(result)).not.toContain('private-value');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('loads repo .env by default and skips provider credentials', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-'));
    initRepo(root);
    mkdirSync(path.join(root, 'app'));
    const envPath = path.join(root, '.env');
    writeFileSync(envPath, [
      'SENDGRID_API_KEY=SG.runtime',
      'RECAPTCHA_SITE_KEY=site-key',
      'RECAPTCHA_SECRET_KEY=secret-key',
      'SESSION_SECRET=session-runtime',
      'SENTRY_DSN=https://public@example.ingest.sentry.io/1',
      'WEBHOOK_URL=http://localhost:4040/webhook',
      'REDIS_URL=redis://127.0.0.1:6379',
      'PRIVATE_DATABASE_URL=postgres://app:pw@db.railway.internal:5432/app',
      'SEARCH_URL=search.internal:9200',
      'LOCAL_DEBUG_FLAG=1',
      'RAILWAY_API_TOKEN=provider-token',
      'GITHUB_TOKEN=github-provider-token',
      'SENTRY_AUTH_TOKEN=sentry-provider-token',
      'NPM_TOKEN=npm-provider-token',
      'VERCEL_TOKEN=vercel-provider-token',
      '',
    ].join('\n'), { mode: 0o600 });

    expect(defaultDeployEnvFilePath(path.join(root, 'app'))).toBe(envPath);
    expect(loadDeployEnvFile({ startDir: path.join(root, 'app') })).toEqual({
      path: envPath,
      vars: {
        RECAPTCHA_SECRET_KEY: 'secret-key',
        RECAPTCHA_SITE_KEY: 'site-key',
        SENDGRID_API_KEY: 'SG.runtime',
        SENTRY_DSN: 'https://public@example.ingest.sentry.io/1',
        SESSION_SECRET: 'session-runtime',
      },
      ignoredKeys: ['LOCAL_DEBUG_FLAG'],
      skippedKeys: ['GITHUB_TOKEN', 'NPM_TOKEN', 'RAILWAY_API_TOKEN', 'SENTRY_AUTH_TOKEN', 'VERCEL_TOKEN'],
      excludedKeys: [],
      localValueKeys: ['PRIVATE_DATABASE_URL', 'REDIS_URL', 'SEARCH_URL', 'WEBHOOK_URL'],
      emptyKeys: [],
    });
  });

  it('prefers environment-specific env files over the base .env', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-specific-'));
    initRepo(root);
    mkdirSync(path.join(root, 'app'));
    const basePath = path.join(root, '.env');
    const prodPath = path.join(root, '.env.production');
    writeFileSync(basePath, 'SENDGRID_API_KEY=SG.base\n', { mode: 0o600 });
    writeFileSync(prodPath, 'SENDGRID_API_KEY=SG.prod\n', { mode: 0o600 });

    expect(defaultDeployEnvFilePath(path.join(root, 'app'), 'production')).toBe(prodPath);
    expect(loadDeployEnvFile({ startDir: path.join(root, 'app'), envName: 'production' })).toEqual({
      path: prodPath,
      vars: {
        SENDGRID_API_KEY: 'SG.prod',
      },
      ignoredKeys: [],
      skippedKeys: [],
      excludedKeys: [],
      localValueKeys: [],
      emptyKeys: [],
    });
    expect(defaultDeployEnvFilePath(path.join(root, 'app'), 'bad/env')).toBe(basePath);
  });

  it('leaves file modes unchanged and loads the defaults after their permissions are private', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-permissions-'));
    initRepo(root);
    mkdirSync(path.join(root, 'app'));
    const basePath = path.join(root, '.env');
    const productionPath = path.join(root, '.env.production');
    writeFileSync(basePath, 'SENDGRID_API_KEY=SG.base\n', { mode: 0o600 });
    writeFileSync(productionPath, 'SENDGRID_API_KEY=SG.prod\n');
    chmodSync(basePath, 0o644);
    chmodSync(productionPath, 0o644);

    const load = () => loadDeployEnvFile({ startDir: root, envName: 'production' });
    expect(load).toThrow(/Remove group and other permissions/);
    expect(statSync(basePath).mode & 0o777).toBe(0o644);
    expect(statSync(productionPath).mode & 0o777).toBe(0o644);
    chmodSync(basePath, 0o600);
    expect(load).toThrow(/Remove group and other permissions/);
    chmodSync(productionPath, 0o600);
    expect(load()?.vars).toEqual({ SENDGRID_API_KEY: 'SG.prod' });
  });

  it('does not change permissions for an explicit arbitrary env file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-explicit-permissions-'));
    initRepo(root);
    const explicitPath = path.join(root, 'private.env');
    writeFileSync(explicitPath, 'SENDGRID_API_KEY=SG.explicit\n');
    chmodSync(explicitPath, 0o644);

    const result = loadDeployEnvFile({
      startDir: root,
      envFile: 'private.env',
    });

    expect(result).not.toHaveProperty('permissionsUpdated');
    expect(statSync(explicitPath).mode & 0o777).toBe(0o644);
  });

  it('reads the base .env when the environment-specific file is missing', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-fallback-'));
    initRepo(root, '/.env\n');
    mkdirSync(path.join(root, 'app'));
    const basePath = path.join(root, '.env');
    const stagingPath = path.join(root, '.env.staging');
    expect(loadDeployEnvFile({ startDir: root, envName: 'staging' })).toBeNull();
    writeFileSync(basePath, 'SENDGRID_API_KEY=SG.base\n', { mode: 0o600 });

    expect(defaultDeployEnvFilePath(path.join(root, 'app'), 'staging')).toBe(basePath);
    expect(loadDeployEnvFile({ startDir: path.join(root, 'app'), envName: 'staging' })).toEqual({
      path: basePath,
      missingEnvSpecificPath: stagingPath,
      vars: {
        SENDGRID_API_KEY: 'SG.base',
      },
      ignoredKeys: [],
      skippedKeys: [],
      excludedKeys: [],
      localValueKeys: [],
      emptyKeys: [],
    });
    expect(existsSync(stagingPath)).toBe(false);
    expect(readFileSync(path.join(root, '.gitignore'), 'utf8')).toBe('/.env\n');
  });

  it('reads only policy-selected portable values from the fallback', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-portable-'));
    initRepo(root);
    mkdirSync(path.join(root, 'app'));
    const stagingPath = path.join(root, '.env.staging');
    writeFileSync(path.join(root, '.env'), [
      'PUBLIC_LABEL=Shared label',
      'CUSTOM_WORKER_FLAG=true',
      'APP_BASE_URL=http://localhost:3000',
      'RAILWAY_TOKEN=provider-token',
      'OWNER_ONLY_SECRET=production-secret',
      '',
    ].join('\n'), { mode: 0o600 });

    const result = loadDeployEnvFile({
      startDir: path.join(root, 'app'),
      envName: 'staging',
      excludeKeys: ['OWNER_ONLY_SECRET'],
    })!;

    expect(result.vars).toEqual({ PUBLIC_LABEL: 'Shared label' });
    expect(result.ignoredKeys).toEqual(['CUSTOM_WORKER_FLAG']);
    expect(result.localValueKeys).toEqual(['APP_BASE_URL']);
    expect(result.skippedKeys).toEqual(['RAILWAY_TOKEN']);
    expect(existsSync(stagingPath)).toBe(false);
  });

  it('inherits portable base values while leaving an existing empty environment file alone', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-empty-target-'));
    initRepo(root);
    const stagingPath = path.join(root, '.env.staging');
    writeFileSync(path.join(root, '.env'), 'PUBLIC_LABEL=Shared label\n', { mode: 0o600 });
    writeFileSync(stagingPath, '', { mode: 0o600 });

    const result = loadDeployEnvFile({ startDir: root, envName: 'staging' })!;

    expect(result.vars).toEqual({ PUBLIC_LABEL: 'Shared label' });
    expect(result.inheritedKeys).toEqual(['PUBLIC_LABEL']);
    expect(readFileSync(stagingPath, 'utf8')).toBe('');
  });

  it('refuses a symlinked environment-specific env file without changing its external target', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-symlink-repo-'));
    const externalRoot = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-symlink-target-'));
    initRepo(root);
    mkdirSync(path.join(root, 'app'));
    writeFileSync(path.join(root, '.gitignore'), '/.env\n/.env.production\n');
    writeFileSync(path.join(root, '.env'), 'SENDGRID_API_KEY=SG.base\n');
    const externalPath = path.join(externalRoot, 'outside.production');
    const original = 'SENDGRID_API_KEY=SG.external\n';
    writeFileSync(externalPath, original);
    symlinkSync(externalPath, path.join(root, '.env.production'));

    try {
      expect(() => loadDeployEnvFile({
        startDir: path.join(root, 'app'),
        envName: 'production',
      })).toThrow(/\.env\.production because it is not a regular file/i);
      expect(readFileSync(externalPath, 'utf8')).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(externalRoot, { recursive: true, force: true });
    }
  });

  it('selects new base keys in memory while retaining environment-specific values', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-sync-'));
    initRepo(root);
    mkdirSync(path.join(root, 'app'));
    const basePath = path.join(root, '.env');
    const stagingPath = path.join(root, '.env.staging');
    writeFileSync(basePath, [
      'SENDGRID_API_KEY=SG.base',
      'SESSION_SECRET=session-base',
      'STRIPE_SECRET_KEY=stripe-base',
      'APP_BASE_URL=http://localhost:3000',
      'CUSTOM_WORKER_FLAG=true',
      'OWNER_MANAGED_SECRET=production-owner-secret',
      'RAILWAY_TOKEN=provider-token',
      '',
    ].join('\n'), { mode: 0o600 });
    writeFileSync(stagingPath, [
      'SENDGRID_API_KEY=SG.staging',
      'SESSION_SECRET=session-base',
      '',
    ].join('\n'), { mode: 0o600 });

    expect(loadDeployEnvFile({
      startDir: path.join(root, 'app'),
      envName: 'staging',
      excludeKeys: ['OWNER_MANAGED_SECRET'],
    })).toEqual({
      path: stagingPath,
      baseEnvPath: basePath,
      inheritedKeys: ['STRIPE_SECRET_KEY'],
      vars: {
        SENDGRID_API_KEY: 'SG.staging',
        SESSION_SECRET: 'session-base',
        STRIPE_SECRET_KEY: 'stripe-base',
      },
      ignoredKeys: ['CUSTOM_WORKER_FLAG'],
      skippedKeys: ['RAILWAY_TOKEN'],
      excludedKeys: ['OWNER_MANAGED_SECRET'],
      localValueKeys: ['APP_BASE_URL'],
      emptyKeys: [],
    });
    const staging = readFileSync(stagingPath, 'utf-8');
    expect(staging).toContain('SENDGRID_API_KEY=SG.staging');
    expect(staging).not.toContain('STRIPE_SECRET_KEY');
    expect(staging).not.toContain('APP_BASE_URL');
    expect(staging).not.toContain('CUSTOM_WORKER_FLAG');
    expect(staging).not.toContain('OWNER_MANAGED_SECRET');
    expect(staging).not.toContain('RAILWAY_TOKEN');
  });

  it('recognizes common local-only values', () => {
    expect(valueLooksLocal('redis://localhost:6379')).toBe(true);
    expect(valueLooksLocal('https://api.service.internal/hook')).toBe(true);
    expect(valueLooksLocal('db.internal:5432')).toBe(true);
    expect(valueLooksLocal('callback.local/path')).toBe(true);
    expect(valueLooksLocal('postgres://app:pw@db.example.com:5432/app')).toBe(false);
  });

  it('supports all and explicit mode with include/exclude lists', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-policy-'));
    initRepo(root);
    const envPath = path.join(root, '.env');
    writeFileSync(envPath, [
      'CUSTOM_WORKER_FLAG=true',
      'LOCAL_DEBUG_FLAG=1',
      'SESSION_SECRET=session-runtime',
      '',
    ].join('\n'), { mode: 0o600 });

    expect(loadDeployEnvFile({
      startDir: root,
      mode: 'all',
      excludeKeys: ['LOCAL_DEBUG_FLAG'],
    })).toEqual({
      path: envPath,
      vars: {
        CUSTOM_WORKER_FLAG: 'true',
        SESSION_SECRET: 'session-runtime',
      },
      ignoredKeys: [],
      skippedKeys: [],
      excludedKeys: ['LOCAL_DEBUG_FLAG'],
      localValueKeys: [],
      emptyKeys: [],
    });

    expect(loadDeployEnvFile({
      startDir: root,
      mode: 'explicit',
      includeKeys: ['CUSTOM_WORKER_FLAG'],
    })).toEqual({
      path: envPath,
      vars: {
        CUSTOM_WORKER_FLAG: 'true',
      },
      ignoredKeys: ['LOCAL_DEBUG_FLAG', 'SESSION_SECRET'],
      skippedKeys: [],
      excludedKeys: [],
      localValueKeys: [],
      emptyKeys: [],
    });
  });

  it('does not copy excluded delegated keys into a new environment-specific env file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-delegated-'));
    initRepo(root);
    mkdirSync(path.join(root, 'app'));
    writeFileSync(path.join(root, '.env'), [
      'ANTHROPIC_API_KEY=owner-key',
      'SENDGRID_API_KEY=sendgrid-key',
      '',
    ].join('\n'), { mode: 0o600 });

    const result = loadDeployEnvFile({
      startDir: path.join(root, 'app'),
      envName: 'production',
      excludeKeys: ['ANTHROPIC_API_KEY'],
    })!;
    expect(existsSync(path.join(root, '.env.production'))).toBe(false);
    expect(result.vars).toEqual({ SENDGRID_API_KEY: 'sendgrid-key' });
    expect(result.emptyKeys).toEqual([]);
  });

  it('does not deploy or copy blank placeholders and provider-only Hypervibe credentials', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-placeholders-'));
    initRepo(root);
    mkdirSync(path.join(root, 'app'));
    const basePath = path.join(root, '.env');
    const productionPath = path.join(root, '.env.production');
    writeFileSync(basePath, [
      '# Hypervibe: required application secret.',
      'SESSION_SECRET=',
      '# Hypervibe: GitHub API connection.',
      'HYPERVIBE_GITHUB_TOKEN=github-api-token',
      '# Hypervibe: Railway connection.',
      'HYPERVIBE_RAILWAY_TOKEN=',
      '# Hypervibe: GitHub package connection.',
      'NODE_AUTH_TOKEN=github-package-token',
      'SENDGRID_API_KEY=SG.runtime',
      '',
    ].join('\n'), { mode: 0o600 });

    const result = loadDeployEnvFile({
      startDir: path.join(root, 'app'),
      envName: 'production',
    })!;

    expect(result.vars).toEqual({ SENDGRID_API_KEY: 'SG.runtime' });
    expect(result.emptyKeys).toEqual(['SESSION_SECRET']);
    expect(result.skippedKeys).toEqual([
      'HYPERVIBE_GITHUB_TOKEN',
      'HYPERVIBE_RAILWAY_TOKEN',
      'NODE_AUTH_TOKEN',
    ]);
    expect(existsSync(productionPath)).toBe(false);
  });

  it('reports a selected blank value as missing instead of deploying it', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-deploy-env-empty-'));
    initRepo(root);
    writeFileSync(path.join(root, '.env'), 'SESSION_SECRET=\n', { mode: 0o600 });

    expect(loadDeployEnvFile({
      startDir: root,
      mode: 'explicit',
      includeKeys: ['SESSION_SECRET'],
    })).toEqual({
      path: path.join(root, '.env'),
      vars: {},
      ignoredKeys: [],
      skippedKeys: [],
      excludedKeys: [],
      localValueKeys: [],
      emptyKeys: ['SESSION_SECRET'],
    });
  });
});
