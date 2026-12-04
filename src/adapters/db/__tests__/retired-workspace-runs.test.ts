import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { initializeDatabase, SqliteAdapter } from '../sqlite.adapter.js';

let directory: string;
afterEach(() => {
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

it('retires imported plans and releases only running applies for retired operations on upgrade', () => {
  directory = mkdtempSync(path.join(tmpdir(), 'hypervibe-upgrade-runs-'));
  const adapter = initializeDatabase(path.join(directory, 'state.db'));
  const db = adapter.getDb();
  db.exec(`
    DELETE FROM schema_migrations WHERE version = 17;
    INSERT INTO projects(id, name) VALUES ('one', 'site'), ('two', 'other');
    INSERT INTO project_owner_journals(project_id, project_name, locator, status) VALUES ('one', 'site', 'saved locator', 'active');
    INSERT INTO project_owner_derivations(project_id, project_name, encrypted) VALUES ('one', 'site', 'saved ciphertext');
    INSERT INTO restored_owner_plans(project_id, plan_id) VALUES ('one', 'imported'), ('two', 'local');
  `);
  const environment = db.prepare('INSERT INTO environments(id, project_id, name) VALUES (?, ?, ?)');
  const run = db.prepare('INSERT INTO runs(id, project_id, environment_id, type, status, plan) VALUES (?, ?, ?, ?, ?, ?)');
  const plan = (id: string, env: string, scope: string) => run.run(id, 'one', env, 'plan', 'succeeded', JSON.stringify({ kind: 'hv_plan', scope }));
  const apply = (id: string, project: string, env: string, status: string, planRunId: string) =>
    run.run(id, project, env, 'apply', status, JSON.stringify({ planRunId }));
  for (const env of ['vault', 'enroll', 'app', 'malformed', 'missing', 'different-env']) environment.run(env, 'one', env);
  environment.run('other', 'two', 'other');
  plan('vault-plan', 'vault', 'owner-vault');
  plan('enroll-plan', 'enroll', 'owner-enroll');
  plan('local', 'app', 'infrastructure-engine');
  plan('imported', 'app', 'infrastructure-engine');
  run.run('unreadable', 'one', 'malformed', 'plan', 'succeeded', 'invalid JSON');
  apply('running-vault', 'one', 'vault', 'running', 'vault-plan');
  apply('running-enroll', 'one', 'enroll', 'running', 'enroll-plan');
  apply('completed-vault', 'one', 'vault', 'succeeded', 'vault-plan');
  apply('pending-enroll', 'one', 'enroll', 'pending', 'enroll-plan');
  apply('running-app', 'one', 'app', 'running', 'local');
  apply('unreadable-parent', 'one', 'malformed', 'running', 'unreadable');
  run.run('unreadable-link', 'one', 'missing', 'apply', 'running', 'invalid JSON');
  apply('wrong-project', 'two', 'other', 'running', 'vault-plan');
  apply('wrong-environment', 'one', 'different-env', 'running', 'vault-plan');

  const unaffected = () => db.prepare("SELECT * FROM runs WHERE id NOT IN ('imported','running-vault','running-enroll') ORDER BY id").all();
  const history = unaffected();
  adapter.migrate();
  expect(db.prepare("SELECT id FROM runs WHERE status = 'cancelled' ORDER BY id").pluck().all())
    .toEqual(['imported', 'running-enroll', 'running-vault']);
  expect(unaffected()).toEqual(history);
  expect(db.prepare('SELECT locator FROM project_owner_journals').pluck().get()).toBe('saved locator');
  expect(db.prepare('SELECT encrypted FROM project_owner_derivations').pluck().get()).toBe('saved ciphertext');
  expect(adapter.migrate()).toEqual([]);
});

it('retires reviews committed by an interrupted restore before their imported-plan markers were written', () => {
  directory = mkdtempSync(path.join(tmpdir(), 'hypervibe-interrupted-restore-'));
  const file = path.join(directory, 'state.db');
  const db = initializeDatabase(file).getDb();
  db.exec('DELETE FROM schema_migrations WHERE version = 17');
  const statuses = ['restoring', 'active', 'enrolling', 'writing'];
  for (const status of statuses) {
    db.prepare('INSERT INTO projects(id, name) VALUES (?, ?)').run(status, status);
    db.prepare('INSERT INTO environments(id, project_id, name) VALUES (?, ?, ?)').run(status, status, 'production');
    db.prepare('INSERT INTO project_owner_journals(project_id, project_name, locator, status) VALUES (?, ?, ?, ?)')
      .run(status, status, 'original locator', status);
    db.prepare("INSERT INTO runs(id, project_id, environment_id, type, status, plan) VALUES (?, ?, ?, 'plan', 'succeeded', ?)")
      .run(status + '-plan', status, status, '{"kind":"hv_plan","scope":"infrastructure-engine"}');
  }
  db.prepare("INSERT INTO runs(id, project_id, environment_id, type, status, plan) VALUES (?, ?, ?, 'apply', 'succeeded', ?)")
    .run('completed', 'restoring', 'restoring', '{"planRunId":"restoring-plan"}');
  expect(db.prepare('SELECT count(*) FROM restored_owner_plans').pluck().get()).toBe(0);
  SqliteAdapter.resetInstance();

  const upgraded = initializeDatabase(file).getDb();
  const runStatus = upgraded.prepare('SELECT status FROM runs WHERE id = ?').pluck();
  expect(runStatus.get('restoring-plan')).toBe('cancelled');
  for (const status of ['active', 'enrolling', 'writing']) expect(runStatus.get(status + '-plan')).toBe('succeeded');
  expect(runStatus.get('completed')).toBe('succeeded');
  expect(upgraded.prepare('SELECT locator FROM project_owner_journals ORDER BY project_id').pluck().all())
    .toEqual(statuses.map(() => 'original locator'));
  upgraded.exec(`INSERT INTO runs(id, project_id, environment_id, type, status, plan)
    VALUES ('fresh-local-plan', 'restoring', 'restoring', 'plan', 'succeeded', '{"kind":"hv_plan"}')`);
  SqliteAdapter.resetInstance();
  expect(initializeDatabase(file).getDb().prepare("SELECT status FROM runs WHERE id = 'fresh-local-plan'").pluck().get())
    .toBe('succeeded');
});
