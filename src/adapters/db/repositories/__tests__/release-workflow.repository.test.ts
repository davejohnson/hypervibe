import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectRepository } from '../project.repository.js';
import { ReleaseWorkflowRepository } from '../release-workflow.repository.js';
import { getDb, initializeDatabase, SqliteAdapter } from '../../sqlite.adapter.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hypervibe-release-workflows-'));
  SqliteAdapter.resetInstance();
  initializeDatabase(path.join(directory, 'hypervibe.db'));
});
afterEach(() => { SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

it('recognizes only the exact file written for that project and environment', () => {
  const projects = new ProjectRepository(), written = new ReleaseWorkflowRepository();
  const app = projects.create({ name: 'app' }), other = projects.create({ name: 'other' });
  written.remember(app.id, 'production', 'name: release\n');
  written.remember(app.id, 'production', 'name: release\n');
  expect(written.wrote(app.id, 'production', 'name: release\n')).toBe(true);
  expect(written.wrote(app.id, 'production', 'name: release\n# edited')).toBe(false);
  expect(written.wrote(app.id, 'staging', 'name: release\n')).toBe(false);
  expect(written.wrote(other.id, 'production', 'name: release\n')).toBe(false);
  expect(getDb().prepare('SELECT COUNT(*) AS n FROM release_workflow_records').get()).toEqual({ n: 1 });
});

it('keeps earlier files after a newer one is written, and forgets them with the project', () => {
  const projects = new ProjectRepository(), written = new ReleaseWorkflowRepository();
  const app = projects.create({ name: 'app' });
  written.remember(app.id, 'production', 'first');
  written.remember(app.id, 'production', 'second');
  expect(written.wrote(app.id, 'production', 'first')).toBe(true);
  getDb().prepare('DELETE FROM projects WHERE id = ?').run(app.id);
  expect(written.wrote(app.id, 'production', 'first')).toBe(false);
});
