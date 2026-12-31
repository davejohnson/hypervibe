import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { SecretStore } from '../../../adapters/secrets/secret-store.js';
import { createCommandRegistry } from '../../../application/commands.js';
import { createCommandContext } from '../../../application/context.js';
import { runWithWorkspaceDirectories } from '../../../lib/workspace-context.js';
import type { CliIo } from '../io.js';
import { runCli } from '../run.js';

let tempDir: string;

beforeEach(() => {
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-fresh-cli-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(tempDir, 'profile'));
  vi.stubEnv('HYPERVIBE_SECRET_KEY', randomBytes(32).toString('hex'));
  SqliteAdapter.getInstance().migrate();
});

afterEach(() => {
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

function captureIo(stdin = '') {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    writeOut(value) {
      stdout += value;
    },
    writeErr(value) {
      stderr += value;
    },
    async readStdin() {
      return stdin;
    },
    async confirm() {
      return false;
    },
    stdinIsTTY: false,
  };
  return { io, stdout: () => stdout, stderr: () => stderr };
}

describe('fresh-project CLI workflow', () => {
  it.each([
    ['blank line between slots, final newline', '\n\n', '\n'],
    ['blank line between slots, no final newline', '\n\n', ''],
    ['adjacent slots, final newline', '\n', '\n'],
    ['adjacent slots, no final newline', '\n', ''],
  ])('saves an unchanged cloud spec with obsolete slots at the end of the template (%s)', async (_label, separator, ending) => {
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    const project = 'dotenv-upgrade';
    const repo = path.join(tempDir, project);
    mkdirSync(path.join(repo, '.hypervibe'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const spec = { version: 1, project, environments: { staging: {
      hosting: { provider: 'cloudrun' },
      envVars: { APP_MODE: 'test', LOG_LEVEL: 'info' },
    } } };
    const specPath = path.join(repo, '.hypervibe', 'spec.json');
    const template = path.join(repo, '.env.example');
    writeFileSync(specPath, JSON.stringify(spec));
    const ownerSlot = '# Set by the project owner\nOWNER_SETTING=\n';
    // Older versions wrote these documentation slots for cloud environments.
    const comment = '# Hypervibe: Runtime value declared in the spec for staging; keep this entry empty to use the reviewed spec value.';
    const slots = ['APP_MODE', 'LOG_LEVEL'].map(key => `${comment}\n# ${key}=`);
    writeFileSync(template, ownerSlot + '\n' + slots.join(separator) + ending);
    execFileSync('git', ['add', '.hypervibe/spec.json', '.env.example'], { cwd: repo });

    const write = captureIo(JSON.stringify({ project, spec }));
    const code = await runWithWorkspaceDirectories([repo], () =>
      runCli(['spec', '--input', '-', '--json'], { io: write.io }));
    const result = JSON.parse(write.stdout());
    expect(code, result.error?.message).toBe(0);
    expect(result).toMatchObject({ ok: true, data: { envTemplate: { removedKeys: ['APP_MODE', 'LOG_LEVEL'] } } });
    expect(readFileSync(template, 'utf8')).toBe(ownerSlot);
    expect(JSON.parse(readFileSync(specPath, 'utf8'))).toMatchObject(spec);
  });

  it('exposes the shared resource note in JSON and human output without blocking a divergent spec', async () => {
    const registry = createCommandRegistry(createCommandContext());
    const write = captureIo(JSON.stringify({
      project: 'cli-resource-parity',
      spec: { project: 'cli-resource-parity', environments: {
        production: { hosting: { provider: 'cloudrun' }, services: {
          web: { startCommand: 'npm start' }, jobs: { workloadKind: 'worker', startCommand: 'npm run jobs' },
        } },
        staging: { hosting: { provider: 'cloudrun' }, services: { web: { startCommand: 'npm start' } } },
      } },
    }));
    expect(await runCli(['spec', '--input', '-', '--json'], { registry, io: write.io, initialize: false })).toBe(0);
    const written = JSON.parse(write.stdout());
    expect(written.warnings).toContainEqual(expect.stringContaining('service:jobs'));
    expect(written.data).not.toHaveProperty('spec');
    const read = captureIo();
    expect(await runCli(['spec', '--project', 'cli-resource-parity', '--json'], { registry, io: read.io, initialize: false })).toBe(0);
    expect(JSON.parse(read.stdout()).data.spec.environments.staging.services.jobs).toBeUndefined();
    expect(JSON.parse(read.stdout()).warnings).toEqual(written.warnings);
    const required = captureIo();
    expect(await runCli(['connections', '--project', 'cli-resource-parity', '--view', 'requirements',
      '--environment', 'staging', '--json'], { registry, io: required.io, initialize: false })).toBe(0);
    expect(JSON.parse(required.stdout()).data.connections).toEqual([expect.objectContaining({
      provider: 'cloudrun', environments: ['staging'], status: 'missing',
    })]);
    const human = captureIo();
    expect(await runCli(['spec', '--project', 'cli-resource-parity'], { registry, io: human.io, initialize: false })).toBe(0);
    expect(human.stdout()).toContain('service:jobs');
    expect(human.stdout()).toContain('may behave differently');
    expect(human.stderr()).toBe('');
  });

  it('reads the bootstrap contract and initializes desired state through the shared command', async () => {
    const oldCwd = process.cwd();
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const repoDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-fresh-cli-repo-')));
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', [
      'remote',
      'add',
      'origin',
      'git@github.com:davejohnson/fresh-cli-app.git',
    ], { cwd: repoDir });

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.chdir(repoDir);
      const registry = createCommandRegistry(createCommandContext());

      const typo = captureIo();
      expect(await runCli(['spec', '--project', 'fresh-cli-ap'], {
        registry,
        io: typo.io,
        initialize: false,
      })).toBe(1);
      expect(typo.stdout()).toContain('Project "fresh-cli-ap" was not found');
      expect(typo.stdout()).toContain('Check the project name');
      expect(typo.stdout()).toContain('fresh-cli-app');
      expect(typo.stdout()).toContain('hypervibe spec');
      expect(typo.stderr()).toBe('');
      expect(new ProjectRepository().findByName('fresh-cli-ap')).toBeNull();

      const read = captureIo();
      expect(await runCli(['spec', '--json'], {
        registry,
        io: read.io,
        initialize: false,
      })).toBe(0);
      expect(JSON.parse(read.stdout())).toMatchObject({
        ok: true,
        data: {
          initialized: false,
          project: { name: 'fresh-cli-app' },
        },
        agentInstruction: { action: 'continue' },
      });
      expect(read.stderr()).toBe('');
      expect(new ProjectRepository().findByName('fresh-cli-app')).toBeNull();

      const write = captureIo(JSON.stringify({
        project: 'fresh-cli-app',
        spec: {
          project: 'fresh-cli-app',
          environments: {
            staging: {
              hosting: { provider: 'cloudrun' },
              services: { web: { startCommand: 'npm start' } },
            },
          },
        },
      }));
      expect(await runCli(['spec', '--input', '-', '--json'], {
        registry,
        io: write.io,
        initialize: false,
      })).toBe(0);
      expect(JSON.parse(write.stdout())).toMatchObject({
        ok: true,
        data: {
          revision: 1,
          project: {
            name: 'fresh-cli-app',
            gitRemoteUrl: 'git@github.com:davejohnson/fresh-cli-app.git',
          },
        },
      });
      expect(write.stderr()).toBe('');
    } finally {
      process.chdir(oldCwd);
      if (oldDisable === undefined) {
        delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      } else {
        process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      }
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
