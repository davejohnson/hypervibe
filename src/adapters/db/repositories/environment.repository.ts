import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'node:util';
import { getDb } from '../sqlite.adapter.js';
import { parseJsonColumn } from '../json.codec.js';
import { projectStateBindingSchema } from '../../../domain/spec/project-engine-state.js';
import { platformBindingsColumnSchema } from '../column.schemas.js';
import type { Environment, CreateEnvironmentInput } from '../../../domain/entities/environment.entity.js';
import { ProjectRepository } from './project.repository.js';
import { keepTaskRevisions, pendingBindingExport, publicPlatformBindings, unverifiedBindingExport, writeRepoBindingsForEnvironment } from '../../../domain/spec/repo-bindings-file.js';
import { ComponentRepository } from './component.repository.js';

export class EnvironmentRepository {
  bindingSource(id: string): string | null {
    const row = getDb().prepare('SELECT source_commit FROM environment_binding_sources WHERE environment_id = ?')
      .get(id) as { source_commit: string } | undefined;
    return row?.source_commit ?? null;
  }

  rememberBindingSource(id: string, commit: string): void {
    getDb().prepare('INSERT OR REPLACE INTO environment_binding_sources(environment_id, source_commit) VALUES (?, ?)')
      .run(id, commit);
  }

  /** Database-only CAS. Call syncRepoBindingsForId only after the transaction commits. */
  replacePlatformBindingsIfUnchanged(expected: Environment, bindings: Record<string, unknown>): boolean {
    return this.writeEnvironment(expected.id, current =>
      current.name === expected.name && current.projectId === expected.projectId
      && isDeepStrictEqual(current.platformBindings, expected.platformBindings) ? { platformBindings: bindings } : null
    ) !== null;
  }
  create(input: CreateEnvironmentInput): Environment {
    const environment = this.importRecorded(input);
    this.syncRepoBindings(environment);
    return environment;
  }

  /** Import an existing export without publishing back into the checkout. */
  importRecorded(input: CreateEnvironmentInput): Environment {
    const db = getDb();
    const shared = input.platformBindings?.projectState === undefined ? undefined : projectStateBindingSchema.parse(input.platformBindings.projectState);
    if (shared && shared.project !== input.projectId) throw new Error('The shared environment belongs to a different project.');
    const id = shared?.environment ?? randomUUID();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO environments (id, project_id, name, platform_bindings, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.projectId,
      input.name,
      JSON.stringify(input.platformBindings ?? {}),
      now,
      now
    );

    return this.findById(id)!;
  }

  findById(id: string): Environment | null {
    const db = getDb();
    const row = db.prepare('SELECT * FROM environments WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  findByProjectId(projectId: string): Environment[] {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM environments WHERE project_id = ? ORDER BY name').all(projectId) as Record<string, unknown>[];
    return rows.map((row) => this.mapRow(row));
  }

  findByProjectAndName(projectId: string, name: string): Environment | null {
    const db = getDb();
    const row = db.prepare('SELECT * FROM environments WHERE project_id = ? AND name = ?').get(projectId, name) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  private writeEnvironment(id: string, change: (current: Environment) => Partial<CreateEnvironmentInput> | null): Environment | null {
    const db = getDb();
    return db.transaction(() => {
      const current = this.findById(id);
      if (!current) return null;
      const updates = change(current);
      if (!updates) return null;
      const source = this.bindingSource(id);
      db.prepare('UPDATE environments SET name = ?, platform_bindings = ?, updated_at = ? WHERE id = ?')
        .run(updates.name ?? current.name, JSON.stringify(updates.platformBindings ?? current.platformBindings), new Date().toISOString(), id);
      const updated = this.findById(id);
      // SQLite invalidates the source on any binding change. Keep the exact prior
      // evidence (including an unpublished export) when only private facts changed.
      if (source && updated && current.name !== updated.name) {
        db.prepare('DELETE FROM environment_binding_sources WHERE environment_id = ?').run(id);
      } else if (source && updated && !this.bindingSource(id)) {
        const before = publicPlatformBindings(current);
        const same = isDeepStrictEqual(before, keepTaskRevisions(before, publicPlatformBindings(updated)));
        this.rememberBindingSource(id, same ? source : unverifiedBindingExport(source));
      }
      return updated;
    }).immediate();
  }

  update(id: string, updates: Partial<CreateEnvironmentInput>): Environment | null {
    const updated = this.writeEnvironment(id, () => updates);
    if (updated) this.syncRepoBindings(updated);
    return updated;
  }

  updatePlatformBindings(id: string, bindings: Record<string, unknown>): Environment | null {
    const updated = this.writeEnvironment(id, current => ({ platformBindings: { ...current.platformBindings, ...bindings } }));
    if (updated) this.syncRepoBindings(updated);
    return updated;
  }

  delete(id: string): boolean {
    const db = getDb();
    const existing = this.findById(id);
    if (!existing) return false;
    this.syncRepoBindings({ ...existing, platformBindings: {} });
    const result = db.prepare('DELETE FROM environments WHERE id = ?').run(id);
    return result.changes > 0;
  }

  private mapRow(row: Record<string, unknown>): Environment {
    return {
      id: row.id as string,
      projectId: row.project_id as string,
      name: row.name as string,
      platformBindings: parseJsonColumn(platformBindingsColumnSchema, row.platform_bindings, `environments.platform_bindings (${row.id})`),
      createdAt: new Date(row.created_at as string),
      updatedAt: new Date(row.updated_at as string),
    };
  }

  syncRepoBindingsForId(id: string): void {
    const environment = this.findById(id);
    if (environment) this.syncRepoBindings(environment);
  }

  private syncRepoBindings(environment: Environment): void {
    const project = new ProjectRepository().findById(environment.projectId);
    if (project) {
      // Persisted provider identity is part of the apply receipt boundary. A
      // malformed or unwritable repository export must fail the operation;
      // the SQLite mutation has already retained the exact identity for retry.
      const file = writeRepoBindingsForEnvironment(project, environment, undefined,
        () => new ComponentRepository().findByEnvironmentId(environment.id));
      if (file) {
        const prior = this.bindingSource(environment.id);
        const receipt = pendingBindingExport(file, prior);
        if (receipt && receipt !== prior) getDb().transaction(() => {
          if (this.bindingSource(environment.id) !== prior || !isDeepStrictEqual(this.findById(environment.id), environment)) return;
          this.rememberBindingSource(environment.id, receipt);
        }).immediate();
      }
    }
  }
}
