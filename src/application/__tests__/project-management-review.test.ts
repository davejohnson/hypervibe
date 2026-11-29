import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';

it('opens the project-owned review for the removed service at the clone’s exact commit with no local project', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'hv-team-review-'));
  const checkout = path.join(directory, 'clone');
  const config = path.join(checkout, '.hypervibe');
  const origin = 'https://github.com/example/project.git';
  const spec = { version: 1, project: 'test-project', gitRemoteUrl: origin, ownerState: { enabled: true },
    environments: { prod: { hosting: { provider: 'cloudrun' }, services: { remaining: {} } } } };
  const bindings = { version: 1, project: 'test-project', environments: { prod: { platformBindings: {
    projectManagementOrigin: 'https://manager.example.test', services: { old: { serviceId: 'old-prod' } },
  } } } };
  mkdirSync(config, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  try {
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(directory, 'teammate.db')).migrate();
    git('init', '-q'); git('remote', 'add', 'origin', origin);
    writeFileSync(path.join(config, 'spec.json'), JSON.stringify(spec));
    writeFileSync(path.join(config, 'bindings.json'), JSON.stringify(bindings));
    git('add', '.'); git('-c','user.name=Teammate','-c','user.email=teammate@example.test','commit','-qm','Remove old web service');
    const registry = createCommandRegistry(createCommandContext());
    const plan = (services: string[]) => runWithWorkspaceDirectories([checkout], () => registry.execute('hv_plan', { scope: 'team-removal', env: 'prod', services }));
    const revision = git('rev-parse','HEAD');
    expect(await plan(['old'])).toMatchObject({ ok: true, data: { status: 'review_required', reviewUrl: 'https://manager.example.test/?service=old&revision=' + revision } });
    expect(await plan(['remaining'])).toMatchObject({ ok: false });
    expect(await plan(['old','remaining'])).toMatchObject({ ok: false });
    writeFileSync(path.join(config, 'bindings.json'), JSON.stringify(bindings).replace('manager.example','uncommitted.example'));
    expect(await plan(['old'])).toMatchObject({ ok: false });
    expect(SqliteAdapter.currentDatabase()?.prepare('select count(*) as n from projects').get()).toEqual({ n: 0 });
  } finally {
    vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true });
  }
});
