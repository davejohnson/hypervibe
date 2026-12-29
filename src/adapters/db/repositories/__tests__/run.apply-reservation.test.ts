import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { EnvironmentRepository } from '../environment.repository.js';
import { ProjectRepository } from '../project.repository.js';
import { applyOwnerIsGone, INTERRUPTED_APPLY, RunRepository } from '../run.repository.js';
import { hostname } from 'node:os';
import { getDb, initializeDatabase, SqliteAdapter } from '../../sqlite.adapter.js';

describe('apply-run reservation persistence', () => {
  let tempDir: string;
  let projectId: string;
  let environmentId: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-apply-reservation-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
    const project = new ProjectRepository().create({ name: 'apply-reservation-test' });
    projectId = project.id;
    environmentId = new EnvironmentRepository().create({
      projectId,
      name: 'production',
    }).id;
  });

  afterEach(() => {
    SqliteAdapter.resetInstance();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function planRunId(name: string): string {
    return new RunRepository().create({
      projectId,
      environmentId,
      type: 'plan',
      plan: {
        kind: 'hv_plan',
        environmentName: 'production',
        specRevision: 1,
        observedFingerprint: null,
        actions: [],
        name,
      },
    }).id;
  }

  it('enforces active-environment and successful-plan uniqueness in SQLite', () => {
    const repository = new RunRepository();
    const firstPlanId = planRunId('first');
    const reservation = repository.reserveApply({
      projectId,
      environmentId,
      planRunId: firstPlanId,
      environmentName: 'production',
      specRevision: 1,
    });
    expect(reservation.reserved).toBe(true);
    if (!reservation.reserved) throw new Error('Expected the first apply reservation to succeed.');

    const now = new Date().toISOString();
    expect(() => getDb().prepare(`
      INSERT INTO runs (
        id, project_id, environment_id, type, status, plan, receipts, started_at, created_at
      )
      VALUES ('raw-running-conflict', ?, ?, 'apply', 'running', ?, '[]', ?, ?)
    `).run(
      projectId,
      environmentId,
      JSON.stringify({ planRunId: planRunId('second') }),
      now,
      now
    )).toThrow(/UNIQUE constraint failed/i);

    repository.updateStatus(reservation.run.id, 'succeeded');
    expect(() => getDb().prepare(`
      INSERT INTO runs (
        id, project_id, environment_id, type, status, plan, receipts, started_at, completed_at, created_at
      )
      VALUES ('raw-success-conflict', ?, ?, 'apply', 'succeeded', ?, '[]', ?, ?, ?)
    `).run(
      projectId,
      environmentId,
      JSON.stringify({ planRunId: firstPlanId }),
      now,
      now,
      now
    )).toThrow(/UNIQUE constraint failed: index 'idx_runs_succeeded_apply_plan'/i);
  });

  it('rejects newer local state before running any missing migration', () => {
    const db = getDb();
    const supportedVersion = db.prepare('SELECT MAX(version) FROM schema_migrations').pluck().get() as number;
    db.exec('DELETE FROM schema_migrations WHERE version = 11');
    db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)')
      .run(999, 'future-schema');
    const before = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();

    expect(() => SqliteAdapter.getInstance().migrate()).toThrow(
      new RegExp(`state uses schema 999.*supports schema ${supportedVersion}\\. Update Hypervibe`)
    );
    expect(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(before);
    expect(new EnvironmentRepository().findById(environmentId)?.projectId).toBe(projectId);
  });

  it('installs the migration over malformed legacy run JSON without weakening the indexes', () => {
    const db = getDb();
    const now = new Date().toISOString();
    db.exec(`
      DROP INDEX idx_runs_succeeded_apply_plan;
      DROP INDEX idx_runs_running_apply_environment;
      DELETE FROM schema_migrations WHERE version IN (11, 13);
    `);
    db.prepare(`
      INSERT INTO runs (
        id, project_id, environment_id, type, status, plan, receipts, completed_at, created_at
      )
      VALUES ('legacy-malformed-apply', ?, ?, 'apply', 'succeeded', '{broken', '[]', ?, ?)
    `).run(projectId, environmentId, now, now);

    expect(() => SqliteAdapter.getInstance().migrate()).not.toThrow();
    const indexes = db.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'index' AND name LIKE 'idx_runs_%_apply_%'
      ORDER BY name
    `).all() as Array<{ name: string }>;
    expect(indexes.map((row) => row.name)).toEqual([
      'idx_runs_running_apply_environment',
      'idx_runs_succeeded_apply_plan',
    ]);
  });

  it('closes an apply whose process is gone, and leaves every other running apply alone', () => {
    const repository = new RunRepository();
    const reserve = (name: string) => repository.reserveApply({ projectId, environmentId, environmentName: 'production', planRunId: planRunId(name), specRevision: 1 });
    const first = reserve('first');
    if (!first.reserved) throw new Error('expected a reservation');
    const owner = (value: unknown) => getDb().prepare(`UPDATE runs SET plan = json_set(plan, '$.owner', json(?)) WHERE id = ?`).run(JSON.stringify(value), first.run.id);
    // Started by this process, by a living process, on another computer, or before owners were recorded: still running.
    for (const alive of [{ pid: process.pid, host: hostname() }, { pid: process.ppid, host: hostname() }, { pid: 2 ** 22 + 1234, host: 'another-computer' }, null]) {
      owner(alive);
      expect(reserve('blocked')).toMatchObject({ reserved: false, reason: 'environment_in_progress', conflictingRunId: first.run.id });
    }
    // Started on this computer by a process that no longer exists.
    owner({ pid: 2 ** 22 + 1234, host: hostname() });
    expect(applyOwnerIsGone({ pid: 2 ** 22 + 1234, host: hostname() })).toBe(true);
    const next = reserve('after');
    expect(next).toMatchObject({ reserved: true });
    expect(repository.findById(first.run.id)).toMatchObject({ status: 'failed', error: INTERRUPTED_APPLY });
    expect(next.reserved && (next.run.plan as { owner?: unknown }).owner).toEqual({ pid: process.pid, host: hostname() });
  });

  it('atomically conflicts when either apply locks the other environment', () => {
    const sourceEnvironmentId = new EnvironmentRepository().create({
      projectId,
      name: 'staging',
    }).id;
    const repository = new RunRepository();
    const migration = repository.reserveApply({
      projectId,
      environmentId,
      planRunId: planRunId('migration'),
      environmentName: 'production',
      specRevision: 1,
      lockEnvironmentIds: [sourceEnvironmentId],
    });
    expect(migration.reserved).toBe(true);

    const sourcePlanId = new RunRepository().create({
      projectId,
      environmentId: sourceEnvironmentId,
      type: 'plan',
      plan: { kind: 'hv_plan', environmentName: 'staging', specRevision: 1, observedFingerprint: null, actions: [] },
    }).id;
    expect(repository.reserveApply({
      projectId,
      environmentId: sourceEnvironmentId,
      planRunId: sourcePlanId,
      environmentName: 'staging',
      specRevision: 1,
    })).toMatchObject({ reserved: false, reason: 'environment_in_progress' });
  });

  it('refuses the same plan when discovering a dead owner and on subsequent attempts', () => {
    const repository = new RunRepository();
    const input = { projectId, environmentId, planRunId: planRunId('lost'), environmentName: 'production', specRevision: 1 };
    const first = repository.reserveApply(input);
    if (!first.reserved) throw new Error('expected a reservation');
    const owner = { pid: 2 ** 22 + 1234, host: hostname() };
    getDb().prepare("UPDATE runs SET plan = json_set(plan, '$.owner', json(?)) WHERE id = ?")
      .run(JSON.stringify(owner), first.run.id);
    const expected = { reserved: false, reason: 'outcome_unknown', conflictingRunId: first.run.id };
    expect(repository.reserveApply(input)).toEqual(expected);
    expect(repository.reserveApply(input)).toEqual(expected);
    expect(repository.findById(first.run.id)).toMatchObject({ status: 'failed', error: INTERRUPTED_APPLY });
    expect(repository.reserveApply({ ...input, planRunId: planRunId('fresh') }).reserved).toBe(true);
  });

  it('keeps additional environments protected when a stored lock list is damaged', () => {
    const repository = new RunRepository();
    const source = new EnvironmentRepository().create({ projectId, name: 'staging' });
    const input = { projectId, environmentId, planRunId: planRunId('migration'), environmentName: 'production', specRevision: 1 };
    const first = repository.reserveApply({ ...input, lockEnvironmentIds: [source.id] });
    if (!first.reserved) throw new Error('expected a reservation');
    const next = { ...input, environmentId: source.id, environmentName: source.name, planRunId: planRunId('second') };
    for (const damaged of [null, [null], 123, ['']]) {
      getDb().prepare("UPDATE runs SET plan = json_set(plan, '$.lockEnvironmentIds', json(?)) WHERE id = ?")
        .run(JSON.stringify(damaged), first.run.id);
      expect(() => repository.reserveApply(next)).toThrow(/environment lock/i);
    }
    expect(repository.findById(first.run.id)?.status).toBe('running');
  });

  it('refuses to bypass the atomic reservation through generic run creation', () => {
    expect(() => new RunRepository().create({
      projectId,
      environmentId,
      type: 'apply',
      plan: { planRunId: planRunId('generic-create') },
    })).toThrow('Apply runs must be created with RunRepository.reserveApply().');
  });

  it('does not grant a reservation when SQLite discards the insert', () => {
    const repository = new RunRepository();
    const plan = planRunId('missing-claim');
    getDb().exec("CREATE TRIGGER skip_apply BEFORE INSERT ON runs WHEN NEW.type='apply' BEGIN SELECT RAISE(IGNORE); END");
    expect(() => repository.reserveApply({
      projectId, environmentId, planRunId: plan, environmentName: 'production', specRevision: 1,
    })).toThrow(/reservation was not stored/);
    expect(repository.findByStatus('running')).toEqual([]);
  });

  it('refuses an apply moved to a different project before it can run the same plan twice', () => {
    const repository = new RunRepository();
    const input = { projectId, environmentId, planRunId: planRunId('moved'), environmentName: 'production', specRevision: 1 };
    const first = repository.reserveApply(input);
    if (!first.reserved) throw new Error('expected a reservation');
    const other = new ProjectRepository().create({ name: 'foreign' });
    const env = new EnvironmentRepository().create({ projectId: other.id, name: 'production' });
    getDb().prepare('UPDATE runs SET project_id = ?, environment_id = ? WHERE id = ?').run(other.id, env.id, first.run.id);
    expect(() => repository.reserveApply(input)).toThrow(/inconsistent scope/);
    expect(repository.findByStatus('running').map(run => run.id)).toEqual([first.run.id]);
  });

  it('serializes a shared native resource across projects and releases the lock after completion', () => {
    const repository = new RunRepository();
    const otherProjectId = new ProjectRepository().create({ name: 'other-resource-owner' }).id;
    const otherEnvironmentId = new EnvironmentRepository().create({ projectId: otherProjectId, name: 'production' }).id;
    const first = repository.reserveApply({ projectId, environmentId, planRunId: planRunId('dns-first'), environmentName: 'production', specRevision: 1,
      lockResourceKeys: ['dns-zone:exact-native-zone', 'dns-zone:exact-native-zone'] });
    if (!first.reserved) throw new Error('Expected first reservation.');
    expect(first.run.plan).toHaveProperty('lockResourceKeys', ['dns-zone:exact-native-zone']);
    const input = { projectId: otherProjectId, environmentId: otherEnvironmentId, planRunId: 'other-dns-plan', environmentName: 'production', specRevision: 1,
      lockResourceKeys: ['dns-zone:exact-native-zone'] };
    expect(repository.reserveApply(input)).toMatchObject({ reserved: false, reason: 'resource_in_progress', conflictingRunId: first.run.id });
    repository.updateStatus(first.run.id, 'failed');
    expect(repository.reserveApply(input)).toMatchObject({ reserved: true });
  });

  it('keeps ordinary environment locks project-scoped when checking global resource locks', () => {
    const repository = new RunRepository();
    const otherProjectId = new ProjectRepository().create({ name: 'independent-resource-owner' }).id;
    const otherEnvironmentId = new EnvironmentRepository().create({ projectId: otherProjectId, name: 'production' }).id;
    expect(repository.reserveApply({ projectId, environmentId, planRunId: planRunId('dns-zone-one'), environmentName: 'production', specRevision: 1,
      lockEnvironmentIds: ['shared-environment-label'], lockResourceKeys: ['dns-zone:one'] }).reserved).toBe(true);
    expect(repository.reserveApply({ projectId: otherProjectId, environmentId: otherEnvironmentId, planRunId: 'independent-dns-plan', environmentName: 'production', specRevision: 1,
      lockEnvironmentIds: ['shared-environment-label'], lockResourceKeys: ['dns-zone:two'] }).reserved).toBe(true);
  });
});
