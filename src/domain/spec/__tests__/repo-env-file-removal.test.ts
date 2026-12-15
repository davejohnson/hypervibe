import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { removeRepoEnvironmentLocalEnv } from '../repo-env-file.js';
import { preflightRepoSpecWrite, writePreflightedRepoSpecFile } from '../repo-spec-file.js';
import { projectSpecSchema } from '../spec.schema.js';

function repo(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'hypervibe-env-removal-')));
  execFileSync('git', ['init', '--quiet'], { cwd: dir });
  return dir;
}

function spec(project: string, environments: string[]) {
  return projectSpecSchema.parse({
    version: 1,
    project,
    environments: Object.fromEntries(environments.map((name) => [name, {
      hosting: { provider: 'railway' }, services: { web: { startCommand: 'npm start' } },
    }])),
  });
}

describe('the private file of an environment that left the spec', () => {
  it('is deleted when it holds only empty slots', () => {
    const dir = repo();
    writeFileSync(path.join(dir, '.env.staging'), '# Hypervibe: Required delegated secret for web\nAPI_KEY=\n# OTHER=\n');
    expect(removeRepoEnvironmentLocalEnv(dir, 'staging')).toEqual({ path: path.join(dir, '.env.staging'), removed: true });
    expect(existsSync(path.join(dir, '.env.staging'))).toBe(false);
  });

  it('is left, with its keys named, when it still holds values, even on repeated cleanup', () => {
    const dir = repo();
    const file = path.join(dir, '.env.staging');
    writeFileSync(file, 'API_KEY=kept-value\nEMPTY=\n');
    expect(removeRepoEnvironmentLocalEnv(dir, 'staging')).toEqual({ path: file, removed: false, keptValues: ['API_KEY'] });
    expect(readFileSync(file, 'utf8')).toContain('kept-value');
    expect(removeRepoEnvironmentLocalEnv(dir, 'staging')).toEqual({ path: file, removed: false, keptValues: ['API_KEY'] });
    expect(readFileSync(file, 'utf8')).toBe('API_KEY=kept-value\nEMPTY=\n');
  });

  it.each(['# OTHER=value\n', 'local.setting=value\n', '# local.setting=value\n', '# archived-token=still-needed\n',
    '# owner note\n'])('preserves settings outside active slots (%s)', content => {
    const dir = repo();
    const file = path.join(dir, '.env.staging');
    writeFileSync(file, content);
    expect(removeRepoEnvironmentLocalEnv(dir, 'staging')).toMatchObject({ path: file, removed: false });
    expect(readFileSync(file, 'utf8')).toBe(content);
  });

  it('never looks outside the repository and reports nothing when there is no file', () => {
    const dir = repo();
    writeFileSync(path.join(dir, '.env'), 'KEEP=1\n');
    expect(removeRepoEnvironmentLocalEnv(dir, '../x')).toBeUndefined();
    expect(removeRepoEnvironmentLocalEnv(dir, 'missing')).toBeUndefined();
    expect(existsSync(path.join(dir, '.env'))).toBe(true);
  });

  it('goes when a saved spec drops the environment, and the others stay', () => {
    const dir = repo();
    const name = path.basename(dir);
    const before = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
    onTestFinished(() => { if (before === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC; else process.env.HYPERVIBE_DISABLE_REPO_SPEC = before; });
    const write = (environments: string[]) => {
      const next = spec(name, environments);
      const preflight = preflightRepoSpecWrite(next, dir);
      if (!preflight) throw new Error('no repository preflight');
      return writePreflightedRepoSpecFile(next, preflight);
    };
    write(['production', 'staging', 'review']);
    expect(existsSync(path.join(dir, '.env.staging'))).toBe(true);
    writeFileSync(path.join(dir, '.env.review'), 'TOKEN=still-needed\n');

    const second = write(['production']);

    expect(existsSync(path.join(dir, '.env.staging'))).toBe(false);
    expect(existsSync(path.join(dir, '.env.production'))).toBe(true);
    expect(second.removedEnvironmentEnvFiles).toEqual([
      { path: path.join(dir, '.env.review'), removed: false, keptValues: ['TOKEN'] },
      { path: path.join(dir, '.env.staging'), removed: true },
    ]);
  });
});
