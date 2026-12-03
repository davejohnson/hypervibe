import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { writeRepoSpecFile } from '../repo-spec-file.js';
import { loadDeployEnvFile } from '../../services/deploy-env-file.js';
import { projectSpecSchema } from '../spec.schema.js';
import {
  ensureRepoEnvFilesIgnored,
  ensureRepoEnvTemplate,
  ensureRepoEnvironmentLocalEnv,
  ensureRepoLocalEnv,
  removeRetiredConnectionSlots,
  specLocalEnvRequirements,
} from '../repo-env-file.js';

function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function initRepo(root: string): void {
  execFileSync('git', ['init', '--quiet'], { cwd: root, env: isolatedGitEnv() });
}

function isIgnored(root: string, file: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '--no-index', '--quiet', '--', file], {
      cwd: root,
      stdio: 'ignore',
      env: isolatedGitEnv(),
    });
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

function mode(filePath: string): number {
  return statSync(filePath).mode & 0o777;
}

describe('repo local env file', () => {
  it('activates only empty commented placeholders, preserves values, and removes broad file access', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-managed-env-'));
    initRepo(root);
    const envPath = path.join(root, '.env');
    writeFileSync(envPath, [
      '# SESSION_SECRET=',
      '# API_TOKEN=example-token',
      '',
    ].join('\n'));
    chmodSync(envPath, 0o640);

    try {
      const result = ensureRepoLocalEnv(root, [
        { key: 'SESSION_SECRET', comment: 'Application session secret' },
        { key: 'API_TOKEN', comment: 'Application API token' },
      ]);
      const content = readFileSync(envPath, 'utf8');

      expect(result).toMatchObject({
        addedKeys: ['API_TOKEN'],
        activatedKeys: ['SESSION_SECRET'],
        commentedKeys: ['SESSION_SECRET'],
        permissionsUpdated: true,
      });
      expect(content).toMatch(/# Hypervibe: Application session secret\nSESSION_SECRET=/);
      expect(content).toContain('# API_TOKEN=example-token');
      expect(content).toMatch(/# Hypervibe: Application API token\nAPI_TOKEN=/);
      expect(mode(envPath)).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates a private env file without changing an already-safe ignore policy', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-private-env-'));
    initRepo(root);
    const gitignorePath = path.join(root, '.gitignore');
    const ignorePolicy = 'node_modules/\n/.env\n';
    writeFileSync(gitignorePath, ignorePolicy);

    try {
      const result = ensureRepoLocalEnv(root, [
        { key: 'SESSION_SECRET', comment: 'Application session secret' },
      ]);

      expect(result.gitignoreUpdated).toBe(false);
      expect(readFileSync(gitignorePath, 'utf8')).toBe(ignorePolicy);
      expect(mode(path.join(root, '.env'))).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('adds an adjacent explanation without replacing a value or owner comment', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-preserved-env-'));
    initRepo(root);
    writeFileSync(path.join(root, '.gitignore'), '/.env\n');
    const envPath = path.join(root, '.env');
    writeFileSync(envPath, '# Keep this owner note.\nSESSION_SECRET=owner-value\n');

    try {
      const requirement = [{
        key: 'SESSION_SECRET',
        comment: 'Application session secret',
      }];
      const first = ensureRepoLocalEnv(root, requirement);
      const firstContent = readFileSync(envPath, 'utf8');
      const second = ensureRepoLocalEnv(root, requirement);

      expect(first).toMatchObject({
        addedKeys: [],
        commentedKeys: ['SESSION_SECRET'],
      });
      expect(firstContent).toBe([
        '# Keep this owner note.',
        '# Hypervibe: Application session secret',
        'SESSION_SECRET=owner-value',
        '',
      ].join('\n'));
      expect(second).toMatchObject({ addedKeys: [], commentedKeys: [] });
      expect(readFileSync(envPath, 'utf8')).toBe(firstContent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refreshes stale managed guidance and keeps tracked templates value-free after a spec update', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-updated-template-comment-'));
    initRepo(root);
    const baseDocument = {
      version: 1,
      project: 'updated-template-comment',
      environments: {
        staging: { hosting: { provider: 'railway' }, services: { web: {} } },
        production: { hosting: { provider: 'railway' }, services: { web: {} } },
      },
    };
    const firstSpec = projectSpecSchema.parse({
      ...baseDocument,
      secrets: {
        SESSION_SECRET: {
          principal: 'owner',
          environments: ['staging'],
          required: true,
        },
      },
    });
    const updatedSpec = projectSpecSchema.parse({
      ...baseDocument,
      secrets: {
        SESSION_SECRET: {
          principal: 'owner',
          environments: ['production'],
          required: false,
        },
      },
    });
    writeFileSync(path.join(root, '.gitignore'), '/.env\n');
    writeFileSync(path.join(root, '.env'), 'SESSION_SECRET=owner-value\n');

    try {
      const firstRequirements = specLocalEnvRequirements(firstSpec);
      const updatedRequirements = specLocalEnvRequirements(updatedSpec);
      ensureRepoEnvTemplate(root, firstRequirements);
      ensureRepoLocalEnv(root, firstRequirements);
      const result = ensureRepoEnvTemplate(root, updatedRequirements);
      const localResult = ensureRepoLocalEnv(root, updatedRequirements);
      const content = readFileSync(path.join(root, '.env.example'), 'utf8');
      const localContent = readFileSync(path.join(root, '.env'), 'utf8');

      expect(result).toMatchObject({
        addedKeys: [],
        commentedKeys: ['SESSION_SECRET'],
      });
      expect(content).toContain(
        '# Hypervibe: Optional delegated secret for production runtime; keep this template empty and place the value only in the gitignored .env before passing this key to hv_plan through secretRefs.\nSESSION_SECRET='
      );
      expect(content).not.toContain('Required delegated secret for staging runtime');
      expect(content).not.toContain('add the value locally');
      expect(content.match(/^# Hypervibe:/gm)).toHaveLength(1);
      expect(localResult.commentedKeys).toEqual(['SESSION_SECRET']);
      expect(localContent).toContain(
        '# Hypervibe: Optional delegated secret for production runtime; add the value locally, then pass this key to hv_plan through secretRefs.\nSESSION_SECRET=owner-value'
      );
      expect(localContent).not.toContain('Required delegated secret for staging runtime');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes the empty slot of a key that left the setup and keeps everything that holds a value or was not its own', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-stale-env-slot-'));
    initRepo(root);
    const baseDocument = {
      version: 1,
      project: 'stale-env-slot',
      environments: { staging: { hosting: { provider: 'railway' }, services: { web: {} } } },
    };
    const owner = { principal: 'owner', environments: ['staging'], required: true };
    const firstSpec = projectSpecSchema.parse({
      ...baseDocument,
      secrets: { KEPT_KEY: owner, DROPPED_EMPTY: owner, DROPPED_WITH_VALUE: owner, GENERATED_DROPPED: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', environments: ['staging'] } },
    });
    const updatedSpec = projectSpecSchema.parse({ ...baseDocument, secrets: { KEPT_KEY: owner } });
    const connectionSlot = '# Hypervibe: GitHub access; add the value locally, then reference this key with hv_connections.\nHYPERVIBE_GITHUB_TOKEN=\n';
    writeFileSync(path.join(root, '.env'), `# mine\nOWNER_EMPTY=\nDROPPED_WITH_VALUE=owner-value\n\n${connectionSlot}`);

    try {
      const write = (spec: typeof firstSpec) => ({
        template: ensureRepoEnvTemplate(root, specLocalEnvRequirements(spec)),
        local: ensureRepoLocalEnv(root, specLocalEnvRequirements(spec)),
        scoped: ensureRepoEnvironmentLocalEnv(root, 'staging', specLocalEnvRequirements(spec, 'staging')),
      });
      write(firstSpec);
      const { template, local, scoped } = write(updatedSpec);
      const localContent = readFileSync(path.join(root, '.env'), 'utf8');
      const templateContent = readFileSync(path.join(root, '.env.example'), 'utf8');
      const scopedContent = readFileSync(path.join(root, '.env.staging'), 'utf8');

      expect(local.removedKeys).toEqual(['DROPPED_EMPTY', 'GENERATED_DROPPED']);
      expect(template.removedKeys).toEqual(['DROPPED_EMPTY', 'DROPPED_WITH_VALUE', 'GENERATED_DROPPED']);
      expect(scoped.removedKeys).toEqual(['DROPPED_EMPTY', 'DROPPED_WITH_VALUE', 'GENERATED_DROPPED']);
      for (const content of [localContent, templateContent, scopedContent]) {
        expect(content).not.toContain('DROPPED_EMPTY');
        expect(content).not.toContain('GENERATED_DROPPED');
        expect(content).toContain('KEPT_KEY=');
        expect(content).not.toMatch(/\n\n\n/);
        expect(content.endsWith('=\n') || content.endsWith('value\n')).toBe(true);
      }
      expect(localContent).toContain('DROPPED_WITH_VALUE=owner-value');
      expect(localContent).toContain('# mine\nOWNER_EMPTY=\n');
      expect(localContent).toContain(connectionSlot);
      expect(ensureRepoLocalEnv(root, specLocalEnvRequirements(updatedSpec)).removedKeys).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes a stale slot that is the last thing in the file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-stale-last-slot-'));
    initRepo(root);
    const spec = (secrets: Record<string, unknown>) => projectSpecSchema.parse({ version: 1, project: 'stale-last-slot',
      environments: { staging: { hosting: { provider: 'railway' }, services: { web: {} } } }, secrets });
    const owner = { principal: 'owner', environments: ['staging'], required: true };
    try {
      ensureRepoLocalEnv(root, specLocalEnvRequirements(spec({ A_KEPT: owner, Z_DROPPED: owner })));
      const write = ensureRepoLocalEnv(root, specLocalEnvRequirements(spec({ A_KEPT: owner })));
      expect(write.removedKeys).toEqual(['Z_DROPPED']);
      expect(readFileSync(path.join(root, '.env'), 'utf8')).toMatch(/^# Hypervibe: [^\n]+\nA_KEPT=\n$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes the empty slot of a connection key now pasted on the local page and nothing else', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-retired-connection-slot-'));
    const file = path.join(root, '.env');
    const hint = '; add the value locally, then reference this key with hv_connections.';
    const kept = [
      '# my own note',
      'HYPERVIBE_GITHUB_PACKAGES_TOKEN=',
      '',
      `# Hypervibe: Manage deployments through the selected Railway workspace connection.${hint}`,
      'HYPERVIBE_RAILWAY_TOKEN=railway-value-in-use',
      '',
      `# Hypervibe: Cloudflare account ID required when the API token is account-owned${hint}`,
      'CLOUDFLARE_ACCOUNT_ID=',
      '',
      'APP_SETTING=1',
    ];
    try {
      expect(removeRetiredConnectionSlots(root, ['HYPERVIBE_SENDGRID_API_KEY'])).toBeUndefined();
      writeFileSync(file, [
        ...kept,
        '',
        '# Hypervibe management credential: SendGrid setup key, separate from the sending key.',
        'HYPERVIBE_SENDGRID_API_KEY=',
        '',
        `# Hypervibe: Cloudflare API token for DNS, custom-domain, and account automation${hint}`,
        'CLOUDFLARE_API_TOKEN=""',
        '',
      ].join('\n'), { mode: 0o600 });
      const covered = ['CLOUDFLARE_API_TOKEN', 'HYPERVIBE_GITHUB_PACKAGES_TOKEN', 'HYPERVIBE_RAILWAY_TOKEN', 'HYPERVIBE_SENDGRID_API_KEY'];

      const write = removeRetiredConnectionSlots(root, covered);

      expect(write).toMatchObject({ path: file, removedKeys: ['CLOUDFLARE_API_TOKEN', 'HYPERVIBE_SENDGRID_API_KEY'] });
      expect(readFileSync(file, 'utf8')).toBe(`${kept.join('\n')}\n`);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(removeRetiredConnectionSlots(root, covered)).toBeUndefined();
      expect(existsSync(path.join(root, '.gitignore'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes no fill-in slots for a cloud environment, clears its old ones and keeps Railway slots and saved values', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-cloud-env-slot-'));
    initRepo(root);
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:tests/cloud-env-slot.git'], { cwd: root });
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    const owner = (environments: string[]) => ({ principal: 'owner', environments, required: true });
    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'cloud-env-slot',
      environments: {
        production: { hosting: { provider: 'cloudrun' }, services: { web: {} }, envVars: { CLOUD_SETTING: 'on' } },
        preview: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
        staging: { hosting: { provider: 'railway' }, services: { web: {} } },
      },
      secrets: {
        CLOUD_ONLY: owner(['production']),
        SHARED: owner(['production', 'staging']),
        CLOUD_GENERATED: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', environments: ['production'] },
      },
    });
    const slot = '# Hypervibe: Required delegated secret for production runtime; add the value locally, then pass this key to hv_plan through secretRefs.';
    writeFileSync(path.join(root, '.env.production'), `${slot}\nCLOUD_ONLY=\n\n${slot}\nSHARED=saved-value\n`);
    writeFileSync(path.join(root, '.env.preview'), `${slot}\nCLOUD_ONLY=\n`);

    try {
      expect(specLocalEnvRequirements(spec).map((entry) => entry.key)).toEqual(['SHARED']);
      expect(specLocalEnvRequirements(spec, 'production')).toEqual([]);
      expect(specLocalEnvRequirements(spec, 'staging').map((entry) => entry.key)).toContain('SHARED');

      writeRepoSpecFile(spec, root);

      expect(readFileSync(path.join(root, '.env.production'), 'utf8')).toBe(`${slot}\nSHARED=saved-value\n`);
      expect(existsSync(path.join(root, '.env.preview'))).toBe(false);
      expect(readFileSync(path.join(root, '.env.staging'), 'utf8')).toContain('\nSHARED=\n');
      expect(readFileSync(path.join(root, '.env'), 'utf8')).not.toContain('CLOUD_');
      expect(isIgnored(root, '.env.production')).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('documents Hypervibe-owned keys with no values or requests for user input', () => {
    const spec = projectSpecSchema.parse({
      version: 1,
      project: 'generated-secrets-stay-in-plans',
      secrets: {
        USER_SUPPLIED_TOKEN: {
          principal: 'github:alice',
          environments: ['production'],
        },
        SESSION_SECRET: {
          ownership: 'hypervibe',
          generator: 'random-base64url-32-v1',
          environments: ['production'],
        },
        APP_SIGNING_SECRET: {
          ownership: 'hypervibe',
          generator: 'random-base64url-32-v1',
          environments: ['production'],
        },
      },
      environments: {
        production: {
          hosting: { provider: 'railway' },
          services: { web: {} },
          envFile: {
            mode: 'explicit',
            include: ['CUSTOM_RUNTIME_VALUE'],
          },
        },
      },
    });

    const requirements = specLocalEnvRequirements(spec);

    expect(requirements.map((requirement) => requirement.key)).toEqual([
      'USER_SUPPLIED_TOKEN',
      'SESSION_SECRET',
      'APP_SIGNING_SECRET',
      'CUSTOM_RUNTIME_VALUE',
    ]);
    for (const key of ['SESSION_SECRET', 'APP_SIGNING_SECRET']) {
      expect(requirements.find((entry) => entry.key === key)?.comment).toContain('generated by Hypervibe');
      expect(requirements.find((entry) => entry.key === key)?.comment).not.toContain('add the value');
    }
  });

  it.each(['railway', 'ecs', 'azure-container-apps'])(
    'prepares value-free runtime documentation in every environment on %s without adopting production values', (provider) => {
      const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-runtime-docs-'));
      initRepo(root);
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:tests/runtime-docs.git'], { cwd: root });
      vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
      const document = projectSpecSchema.parse({
        version: 1, project: 'runtime-docs',
        secrets: { APP_SIGNING_KEY: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', environments: ['staging'] } },
        environments: {
          production: { hosting: { provider }, services: { web: {} }, envFile: { mode: 'off' } },
          staging: { hosting: { provider }, services: { web: {} }, envFile: { mode: 'off' }, envVars: { CONTACT_EMAIL: 'chosen@example.test' } },
        },
      });
      writeFileSync(path.join(root, '.env.production'), 'CONTACT_EMAIL=existing-production-owner\n', { mode: 0o600 });
      try {
        const result = writeRepoSpecFile(document, root)!;
        expect(result.environmentEnvFiles.map((entry) => path.basename(entry.path))).toEqual(['.env.production', '.env.staging']);
        for (const file of ['.env', '.env.example', '.env.staging', '.env.production']) {
          const content = readFileSync(path.join(root, file), 'utf8');
          expect(content).toMatch(/^# APP_SIGNING_KEY=$/m);
          expect(content).toContain('CONTACT_EMAIL=');
          expect(content).not.toContain('chosen@example.test');
          if (file !== '.env.example') {
            expect(isIgnored(root, file)).toBe(true);
            expect(mode(path.join(root, file))).toBe(0o600);
          }
        }
        expect(readFileSync(path.join(root, '.env.production'), 'utf8')).toContain('CONTACT_EMAIL=existing-production-owner');
        expect(readFileSync(path.join(root, '.env.production'), 'utf8')).toContain('not managed here');
        expect(readFileSync(path.join(root, '.env.staging'), 'utf8')).toContain('generated by Hypervibe');
        const loaded = loadDeployEnvFile({ startDir: root, envName: 'staging', mode: 'all', excludeKeys: ['APP_SIGNING_KEY'] });
        expect(loaded?.vars).toEqual({});
        const before = readFileSync(path.join(root, '.env.production'), 'utf8');
        const repeated = writeRepoSpecFile(document, root)!;
        expect(repeated.environmentEnvFiles.every((entry) => !entry.addedKeys.length && !entry.commentedKeys.length)).toBe(true);
        expect(readFileSync(path.join(root, '.env.production'), 'utf8')).toBe(before);
        // Documentation must not mask a later explicit portable base input.
        writeFileSync(path.join(root, '.env'), 'CONTACT_EMAIL=local-override@example.test\n', { mode: 0o600 });
        expect(loadDeployEnvFile({ startDir: root, envName: 'staging', mode: 'all', excludeKeys: ['APP_SIGNING_KEY'] })?.vars)
          .toEqual({ CONTACT_EMAIL: 'local-override@example.test' });
        expect(JSON.parse(readFileSync(path.join(root, '.hypervibe/spec.json'), 'utf8')).secrets.APP_SIGNING_KEY.environments).toEqual(['staging']);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('rejects a tracked environment file before writing any placeholders or spec', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-tracked-runtime-docs-'));
    initRepo(root);
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:tests/runtime-docs.git'], { cwd: root });
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    writeFileSync(path.join(root, '.env'), '# Preserve exactly\n');
    writeFileSync(path.join(root, '.env.production'), '# Tracked file\n');
    execFileSync('git', ['add', '.env.production'], { cwd: root });
    try {
      const document = projectSpecSchema.parse({ version: 1, project: 'runtime-docs', environments: {
        production: { hosting: { provider: 'railway' }, services: { web: {} }, envVars: { CONTACT_EMAIL: 'chosen@example.test' } },
      } });
      expect(() => writeRepoSpecFile(document, root)).toThrow('git already tracks .env.production');
      expect(readFileSync(path.join(root, '.env'), 'utf8')).toBe('# Preserve exactly\n');
      expect(existsSync(path.join(root, '.hypervibe/spec.json'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed instead of adding ignore rules around an already-tracked env file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-tracked-env-'));
    initRepo(root);
    const envPath = path.join(root, '.env');
    writeFileSync(envPath, 'SESSION_SECRET=owner-value\n');
    execFileSync('git', ['add', '--force', '.env'], { cwd: root, env: isolatedGitEnv() });

    try {
      expect(() => ensureRepoLocalEnv(root, [
        { key: 'SESSION_SECRET', comment: 'Application session secret' },
      ])).toThrow(/git already tracks \.env/i);
      expect(readFileSync(envPath, 'utf8')).toBe('SESSION_SECRET=owner-value\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores only the exact generated secret files and leaves env support files trackable', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-exact-env-ignore-'));
    initRepo(root);

    try {
      const result = ensureRepoEnvFilesIgnored(root, ['.env', '.env.production']);
      const policy = readFileSync(path.join(root, '.gitignore'), 'utf8');

      expect(result.updated).toBe(true);
      expect(policy).toContain('/.env\n');
      expect(policy).toContain('/.env.production\n');
      expect(policy).not.toContain('/.env.*');
      expect(isIgnored(root, '.env')).toBe(true);
      expect(isIgnored(root, '.env.production')).toBe(true);
      expect(isIgnored(root, '.env.example')).toBe(false);
      expect(isIgnored(root, '.env.test.example')).toBe(false);
      expect(isIgnored(root, '.env.defaults')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a value-free .env.example trackable when an existing broad owner rule ignores it', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-env-example-ignore-'));
    initRepo(root);
    const gitignorePath = path.join(root, '.gitignore');
    writeFileSync(gitignorePath, '.env*\n');
    const templatePath = path.join(root, '.env.example');
    const template = [
      '# Hypervibe: keep this template empty.',
      'SESSION_SECRET=',
      '# OPTIONAL_TOKEN=""',
      '',
    ].join('\n');
    writeFileSync(templatePath, template);

    try {
      const result = ensureRepoEnvFilesIgnored(root, ['.env']);

      expect(result.updated).toBe(true);
      expect(readFileSync(gitignorePath, 'utf8')).toContain('!/.env.example\n');
      expect(readFileSync(templatePath, 'utf8')).toBe(template);
      expect(isIgnored(root, '.env')).toBe(true);
      expect(isIgnored(root, '.env.example')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to unignore a secret-bearing .env.example and preserves both files', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-secret-template-ignore-'));
    initRepo(root);
    const gitignorePath = path.join(root, '.gitignore');
    const originalPolicy = '.env*\n';
    writeFileSync(gitignorePath, originalPolicy);
    const templatePath = path.join(root, '.env.example');
    const originalTemplate = [
      'SESSION_SECRET=',
      '# API_TOKEN=owner-secret',
      'OTHER_TOKEN=another-secret',
      '',
    ].join('\n');
    writeFileSync(templatePath, originalTemplate);

    try {
      expect(() => ensureRepoEnvFilesIgnored(root, ['.env'])).toThrow(
        /Refusing to make \.env\.example trackable because it contains non-empty assignment\(s\) for API_TOKEN, OTHER_TOKEN.*Move every value into the gitignored \.env/i
      );
      expect(readFileSync(gitignorePath, 'utf8')).toBe(originalPolicy);
      expect(readFileSync(templatePath, 'utf8')).toBe(originalTemplate);
      expect(isIgnored(root, '.env.example')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed without writing when git cannot verify the repository', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-not-a-repo-'));

    try {
      expect(() => ensureRepoLocalEnv(root, [
        { key: 'SESSION_SECRET', comment: 'Application session secret' },
      ])).toThrow(/could not verify the git repository/i);
      expect(() => readFileSync(path.join(root, '.env'), 'utf8')).toThrow();
      expect(() => readFileSync(path.join(root, '.gitignore'), 'utf8')).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses repository-local safety checks when inherited global git config is unreadable', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-isolated-git-config-'));
    initRepo(root);
    const invalidConfigPath = path.join(root, 'invalid-global-git-config');
    writeFileSync(invalidConfigPath, '[invalid\n');
    const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = invalidConfigPath;

    try {
      const result = ensureRepoLocalEnv(root, [
        { key: 'SESSION_SECRET', comment: 'Application session secret' },
      ]);

      expect(result.gitignoreUpdated).toBe(true);
      expect(isIgnored(root, '.env')).toBe(true);
      expect(readFileSync(path.join(root, '.env'), 'utf8')).toContain('SESSION_SECRET=');
    } finally {
      if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a symlinked .env without changing its external target', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-symlink-env-repo-'));
    const externalRoot = mkdtempSync(path.join(tmpdir(), 'hypervibe-symlink-env-target-'));
    initRepo(root);
    writeFileSync(path.join(root, '.gitignore'), '/.env\n');
    const externalPath = path.join(externalRoot, 'outside.env');
    const original = 'SESSION_SECRET=external-value\n';
    writeFileSync(externalPath, original);
    symlinkSync(externalPath, path.join(root, '.env'));

    try {
      expect(() => ensureRepoLocalEnv(root, [
        { key: 'SESSION_SECRET', comment: 'Application session secret' },
      ])).toThrow(/\.env because it is not a regular file/i);
      expect(readFileSync(externalPath, 'utf8')).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(externalRoot, { recursive: true, force: true });
    }
  });

  it('refuses a symlinked .env.example without changing its external target', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-symlink-template-repo-'));
    const externalRoot = mkdtempSync(path.join(tmpdir(), 'hypervibe-symlink-template-target-'));
    initRepo(root);
    const externalPath = path.join(externalRoot, 'outside.example');
    const original = '# Owner template\nSESSION_SECRET=owner-example\n';
    writeFileSync(externalPath, original);
    symlinkSync(externalPath, path.join(root, '.env.example'));

    try {
      expect(() => ensureRepoEnvTemplate(root, [{
        key: 'SESSION_SECRET',
        comment: 'Application session secret',
      }])).toThrow(/\.env\.example because it is not a regular file/i);
      expect(readFileSync(externalPath, 'utf8')).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(externalRoot, { recursive: true, force: true });
    }
  });

  it('refuses a symlinked .gitignore without changing its external target', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hypervibe-symlink-ignore-repo-'));
    const externalRoot = mkdtempSync(path.join(tmpdir(), 'hypervibe-symlink-ignore-target-'));
    initRepo(root);
    const externalPath = path.join(externalRoot, 'outside-gitignore');
    const original = 'owner-rule/\n';
    writeFileSync(externalPath, original);
    symlinkSync(externalPath, path.join(root, '.gitignore'));

    try {
      expect(() => ensureRepoLocalEnv(root, [
        { key: 'SESSION_SECRET', comment: 'Application session secret' },
      ])).toThrow(/\.gitignore because it is not a regular file/i);
      expect(readFileSync(externalPath, 'utf8')).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(externalRoot, { recursive: true, force: true });
    }
  });
});
