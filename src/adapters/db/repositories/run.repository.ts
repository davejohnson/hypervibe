import { hostname } from 'node:os';
import { legacyApplyOwnerIsGone } from '../legacy-apply-owner.js';
import { productionSource } from '../../../lib/production-source.js';
import { randomUUID } from 'crypto';
import { lstatSync } from 'node:fs';
import { runPlanReportPath, savedPlanCloudTarget, writeRunPlanReport } from '../../storage/plan-report-files.js';
import type { ReportCloudTarget } from '../../../domain/plan/plan-report.js';
import { getDb } from '../sqlite.adapter.js';
import { parseJsonColumn } from '../json.codec.js';
import { runPlanColumnSchema, runReceiptsColumnSchema } from '../column.schemas.js';
import type { Run, CreateRunInput, RunStatus, RunReceipt } from '../../../domain/entities/run.entity.js';
import { engineSegmentOf, type AppliedEngineDeclaration, type EngineRetirementScope, type EngineStateIdentity } from '../../../domain/ports/infrastructure-engine.port.js';
import { parseLegacyEngineOperations } from '../../../domain/plan/engine-operations.js';
import type { PlanAction } from '../../../domain/plan/plan.types.js';

export interface ReserveApplyInput {
  projectId: string;
  environmentId: string;
  planRunId: string;
  environmentName: string;
  specRevision: number;
  /** Additional environment ids whose durable data this apply reads/writes. */
  lockEnvironmentIds?: string[];
  /** Exact shared resource identities; unlike environment locks, these span projects. */
  lockResourceKeys?: string[];
}

export type ReserveApplyResult =
  | { reserved: true; run: Run }
  | {
    reserved: false;
    reason: 'already_applied' | 'outcome_unknown' | 'plan_in_progress' | 'environment_in_progress' | 'resource_in_progress';
    conflictingRunId: string;
  };

function isSavedPlan(run: Run): boolean {
  return run.type === 'plan' && 'kind' in run.plan && run.plan.kind === 'hv_plan';
}

/** A grouped action can remove one address while creating or updating another. */
function retainedAfterApply(action: PlanAction, address: string): boolean {
  const segment = engineSegmentOf(action);
  if (!segment || new Set(segment.addresses).size !== segment.addresses.length
    || (action.type === 'destroy' && segment.addresses.length === 1)) return false;
  if (segment.operations !== undefined) {
    const operation = segment.operations?.[address];
    return operation === 'create' || operation === 'update' || operation === 'replace' || operation === 'import';
  }
  if (action.type === 'create' || action.type === 'update' || segment.addresses.length === 1) return true;

  // Older plans recorded the individual operations in their generated review sentence.
  // Require an exact clause for every segment address, in the same order, before using it.
  const parsed = parseLegacyEngineOperations(action.reason, segment.addresses);
  if (!parsed) return false;
  if (action.type === 'destroy' && !parsed.some(entry => entry.operation === 'delete')) return false;
  return parsed.find(entry => entry.address === address)?.operation !== 'delete';
}

export const INTERRUPTED_APPLY = 'The process that started this apply stopped before it finished, so its outcome is unknown. Check the environment with hv_status, then plan again.';

function lockKeys(value: unknown, kind: 'environment' | 'resource'): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((key): key is string => typeof key === 'string' && key.trim().length > 0)) {
    throw new Error(`Apply ${kind} lock identities are unreadable; existing mutation authority was preserved.`);
  }
  return value;
}

/**
 * True only when the apply was started on this computer by a process that no longer exists. An apply with no
 * recorded owner, or one started elsewhere, is left alone: it may still be running.
 */
export function applyOwnerIsGone(owner: unknown): boolean {
  const { pid, host } = (owner ?? {}) as { pid?: unknown; host?: unknown };
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || host !== hostname() || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

export class RunRepository {
  /** Only the latest attempt that could have changed the resource can prove ownership. */
  appliedEngineDeclarations(state: EngineStateIdentity, scope: EngineRetirementScope, addresses: string[]): AppliedEngineDeclaration[] {
    if (!addresses.length || state.partition !== 'environment' || state.provider !== scope.provider) return [];
    const rows = getDb().prepare(`
      WITH history AS (
        SELECT o.key AS address, o.value AS outcome, p.plan AS document, a.value AS action,
          r.value AS receipt, ROW_NUMBER() OVER (PARTITION BY o.key ORDER BY u.rowid DESC, r.key DESC) AS latest
        FROM runs u JOIN runs p ON p.id = json_extract(u.plan, '$.planRunId')
        JOIN json_each(u.receipts) r JOIN json_each(r.value, '$.result.outcomes') o
        JOIN json_each(p.plan, '$.actions') a ON json_extract(a.value, '$.id') = json_extract(r.value, '$.step')
        WHERE u.project_id = ? AND u.environment_id = ? AND u.type = 'apply'
          AND p.project_id = u.project_id AND p.environment_id = u.environment_id AND p.type = 'plan'
          AND o.key IN (SELECT value FROM json_each(?))
          AND o.value IS NOT 'not_started'
          AND json_extract(r.value, '$.result.engineSegment') = 'opentofu:' || json_extract(p.plan, '$.engine.planId')
      )
      SELECT address, json_extract(document, '$.engine.planId') AS planId,
        json_extract(action, '$.metadata.engineSegment.configurationDigest') AS configurationDigest,
        json_extract(action, '$.id') AS actionId, json_extract(action, '$.resource.kind') AS kind,
        json_extract(action, '$.resource.name') AS name, json_extract(document, ?) AS target, action
      FROM history
      WHERE latest = 1 AND outcome = 'succeeded'
        AND json_extract(document, '$.kind') = 'hv_plan' AND json_extract(document, '$.scope') = 'infrastructure-engine'
        AND json_extract(document, '$.engine.teardown') IS NOT 1
        AND json_extract(document, '$.engine.state.provider') = ?
        AND json_extract(document, '$.engine.state.partition') = 'environment'
        AND json_extract(document, '$.engine.state.projectId') = ? AND json_extract(document, '$.engine.state.environmentId') = ?
        AND json_extract(action, '$.resource.provider') = ? AND json_extract(action, '$.verified') = 1
        AND json_extract(action, '$.type') IN ('create', 'update', 'replace', 'destroy')
        AND json_extract(action, '$.metadata.engineSegment.id') = json_extract(receipt, '$.result.engineSegment')
        AND address IN (SELECT value FROM json_each(action, '$.metadata.engineSegment.addresses'))
    `).all(state.projectId, state.environmentId, JSON.stringify(addresses), '$.engine.' + scope.provider,
      scope.provider, state.projectId, state.environmentId, scope.provider) as Array<AppliedEngineDeclaration & { target: string | null; action: string }>;
    return rows.flatMap(({ target: rawTarget, action, ...proof }) => {
      const target = JSON.parse(rawTarget ?? 'null') as Record<string, unknown> | null;
      if (!target || !Object.entries(scope).every(([key, value]) => key === 'provider' || target[key] === value)) return [];
      return retainedAfterApply(JSON.parse(action) as PlanAction, proof.address) ? [proof] : [];
    });
  }

  create(input: CreateRunInput): Run {
    if (input.type === 'apply') {
      throw new Error('Apply runs must be created with RunRepository.reserveApply().');
    }

    const db = getDb();
    const id = randomUUID();
    const now = new Date().toISOString();

    const source = input.type === 'plan' ? productionSource.getStore() : undefined;
    const plan = source !== undefined ? { ...input.plan, productionSource: source } : input.plan;

    // A report write failure must not leave an undisclosed executable plan.
    return db.transaction(() => {
      db.prepare(`
        INSERT INTO runs (id, project_id, environment_id, type, status, plan, receipts, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.projectId,
        input.environmentId,
        input.type,
        'pending',
        JSON.stringify(plan ?? {}),
        JSON.stringify([]),
        now
      );

      const run = this.findById(id)!;
      if (isSavedPlan(run)) writeRunPlanReport(run);
      return run;
    })();
  }

  /**
   * Atomically reserves mutation authority for a persisted plan.
   *
   * BEGIN IMMEDIATE serializes the conflict checks with the insert across
   * processes sharing this SQLite database. Schema constraints independently
   * enforce one running apply per environment and one successful apply per
   * plan, so a future caller cannot accidentally weaken the invariant.
   */
  reserveApply(input: ReserveApplyInput): ReserveApplyResult {
    const db = getDb();
    return db.transaction((): ReserveApplyResult => {
      // Only a preflight block can safely reuse an import review. A failed or blocked
      // volume plan can also contain a completed change or an unresolved write.
      const prior = db.prepare<[string, string, string, string], { id: string; status: string; project_id: string; environment_id: string }>(`
        SELECT id, status, project_id, environment_id
        FROM runs
        WHERE type = 'apply'
          AND json_valid(plan)
          AND json_type(plan, '$.planRunId') = 'text'
          AND json_extract(plan, '$.planRunId') = ?
          AND CASE
            WHEN status = 'succeeded' OR (status = 'failed' AND error = ?) THEN 1
            WHEN status IN ('failed','pending','cancelled') AND EXISTS (
              SELECT 1 FROM runs p WHERE p.id = ? AND p.type = 'plan' AND json_extract(p.plan, '$.scope') = 'database-import'
            ) THEN 1
            WHEN NOT EXISTS (
              SELECT 1 FROM runs p WHERE p.id = ? AND p.type = 'plan' AND json_extract(p.plan, '$.scope') = 'service-volumes'
            ) THEN 0
            WHEN status = 'pending' THEN 1
            WHEN status NOT IN ('failed','blocked','cancelled') THEN 0
            WHEN json_type(receipts) IS NOT 'array' THEN 1
            -- Only one pending write followed by its own confirmed failure
            -- proves no effect. A sibling or duplicate intent remains unresolved.
            WHEN status = 'failed' AND json_array_length(receipts) = 2
              AND json_extract(receipts, '$[0].status') = 'pending'
              AND json_extract(receipts, '$[1].status') = 'failure'
              AND json_type(receipts, '$[0].step') = 'text'
              AND trim(json_extract(receipts, '$[0].step')) <> ''
              AND json_extract(receipts, '$[0].step') = json_extract(receipts, '$[1].step') THEN 0
            ELSE EXISTS (
              SELECT 1 FROM json_each(receipts) r
              WHERE coalesce(json_extract(r.value, '$.status'), '') NOT IN ('failure','blocked','skipped')
            )
            END
        ORDER BY status = 'succeeded' DESC, created_at ASC
        LIMIT 1
      `).get(input.planRunId, INTERRUPTED_APPLY, input.planRunId, input.planRunId);
      if (prior) {
        if (prior.project_id !== input.projectId || prior.environment_id !== input.environmentId) {
          throw new Error('Previous apply has inconsistent scope.');
        }
        return {
          reserved: false,
          reason: prior.status === 'succeeded' ? 'already_applied' : 'outcome_unknown',
          conflictingRunId: prior.id,
        };
      }

      const requestedEnvironmentIds = new Set([
        input.environmentId,
        ...lockKeys(input.lockEnvironmentIds, 'environment'),
      ]);
      const requestedResourceKeys = new Set(lockKeys(input.lockResourceKeys, 'resource'));
      const activeApplies = db.prepare(`
        SELECT *
        FROM runs
        WHERE type = 'apply'
          AND status = 'running'
          AND (project_id = ? OR ? = 1 OR CASE WHEN json_valid(plan) THEN json_extract(plan, '$.planRunId') END = ?)
        ORDER BY created_at ASC
      `).all(input.projectId, requestedResourceKeys.size > 0 ? 1 : 0, input.planRunId) as Record<string, unknown>[];
      let conflictReason: 'outcome_unknown' | 'plan_in_progress' | 'environment_in_progress' | 'resource_in_progress' = 'environment_in_progress';
      const activeApply = activeApplies.find((candidate) => {
        const activeDocument = parseJsonColumn(
          runPlanColumnSchema,
          candidate.plan,
          `runs.plan (${candidate.id})`
        ) as Record<string, unknown>;
        if (activeDocument.planRunId === input.planRunId &&
          (candidate.project_id !== input.projectId || candidate.environment_id !== input.environmentId)) {
          throw new Error('Active apply has inconsistent scope.');
        }
        // An apply whose process died can never finish. Close it here, or it would hold its environment for good.
        if (applyOwnerIsGone(activeDocument.owner)) {
          const closed = db.prepare(`UPDATE runs SET status = 'failed', error = ?, completed_at = ?
            WHERE id = ? AND status = 'running' AND plan = ?`)
            .run(INTERRUPTED_APPLY, new Date().toISOString(), candidate.id, candidate.plan);
          if (closed.changes !== 1) throw new Error('Could not verify the interrupted apply owner.');
          if (activeDocument.planRunId === input.planRunId) {
            conflictReason = 'outcome_unknown';
            return true;
          }
          return false;
        }
        const environmentConflict = candidate.project_id === input.projectId
          && (requestedEnvironmentIds.has(candidate.environment_id as string)
            || lockKeys(activeDocument.lockEnvironmentIds, 'environment').some(id => requestedEnvironmentIds.has(id)));
        const resourceConflict = requestedResourceKeys.size > 0
          && lockKeys(activeDocument.lockResourceKeys, 'resource').some(key => requestedResourceKeys.has(key));
        if (!environmentConflict && !resourceConflict) return false;
        conflictReason = activeDocument.planRunId === input.planRunId ? 'plan_in_progress'
          : environmentConflict ? 'environment_in_progress' : 'resource_in_progress';
        return true;
      });
      if (activeApply) {
        return {
          reserved: false,
          reason: conflictReason,
          conflictingRunId: activeApply.id as string,
        };
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const plan = JSON.stringify({
        planRunId: input.planRunId,
        environmentName: input.environmentName,
        specRevision: input.specRevision,
        lockEnvironmentIds: [...requestedEnvironmentIds],
        owner: { pid: process.pid, host: hostname() },
        ...(requestedResourceKeys.size ? { lockResourceKeys: [...requestedResourceKeys].sort() } : {}),
      });
      db.prepare(`
        INSERT INTO runs (id, project_id, environment_id, type, status, plan, receipts, started_at, created_at)
        VALUES (?, ?, ?, 'apply', 'running', ?, '[]', ?, ?)
      `).run(id, input.projectId, input.environmentId, plan, now, now);
      const stored = db.prepare<[string, string, string, string], Record<string, unknown>>(`
        SELECT * FROM runs WHERE id = ? AND project_id = ? AND environment_id = ?
          AND type = 'apply' AND status = 'running' AND completed_at IS NULL AND plan = ?
      `).get(id, input.projectId, input.environmentId, plan);
      if (!stored) throw new Error('Apply reservation was not stored with its original owner.');
      return { reserved: true, run: this.mapRow(stored) };
    }).immediate();
  }

  findById(id: string): Run | null {
    const db = getDb();
    const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  latestApplyForPlan(plan: Run): Run | null {
    const row = getDb().prepare(`
      SELECT * FROM runs
      WHERE environment_id = ? AND project_id = ? AND type = 'apply'
        AND json_valid(plan) AND json_extract(plan, '$.planRunId') = ?
      ORDER BY rowid DESC LIMIT 1
    `).get(plan.environmentId, plan.projectId, plan.id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  /** Preserve receipts and the unknown outcome. Current and foreign owner records follow the normal reservation path. */
  markLegacyApplyInterrupted(run: Run): Run | undefined {
    if (run.type !== 'apply' || 'owner' in run.plan || !('planRunId' in run.plan) || typeof run.plan.planRunId !== 'string') return;
    if (run.status === 'failed' && run.error === INTERRUPTED_APPLY) return run;
    const db = getDb();
    if (run.status !== 'running' || !run.startedAt || !legacyApplyOwnerIsGone(db.name, run.startedAt)) return;
    db.prepare(`UPDATE runs SET status = 'failed', error = ?, completed_at = ?
      WHERE id = ? AND project_id = ? AND environment_id = ? AND type = 'apply' AND status = 'running'
      AND started_at = ? AND json_type(plan, '$.owner') IS NULL AND json_extract(plan, '$.planRunId') = ?`)
      .run(INTERRUPTED_APPLY, new Date().toISOString(), run.id, run.projectId, run.environmentId, run.startedAt.toISOString(), run.plan.planRunId);
    const current = this.findById(run.id);
    if (current?.status === 'failed' && current.error === INTERRUPTED_APPLY) return current;
  }

  findByProjectId(projectId: string, limit = 50): Run[] {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?').all(projectId, limit) as Record<string, unknown>[];
    return rows.map((row) => this.mapRow(row));
  }

  findByEnvironmentId(environmentId: string, limit = 50): Run[] {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM runs WHERE environment_id = ? ORDER BY created_at DESC LIMIT ?').all(environmentId, limit) as Record<string, unknown>[];
    return rows.map((row) => this.mapRow(row));
  }

  /** An unresolved submission survives unrelated plans, terminated processes and later observation attempts. */
  latestNativeReleaseReceipt(environmentId: string, step: string): RunReceipt | undefined {
    const row = getDb().prepare(`
      SELECT a.id FROM runs a JOIN runs p ON p.id = json_extract(a.plan, '$.planRunId'), json_each(a.receipts) r
      WHERE a.type = 'apply' AND a.environment_id = ? AND p.environment_id = a.environment_id AND p.project_id = a.project_id
        AND p.type = 'plan' AND json_extract(p.plan, '$.scope') = 'native-commit-release'
        AND json_extract(r.value, '$.step') = ? AND json_type(r.value, '$.result.commitSha') = 'text'
      ORDER BY a.rowid DESC LIMIT 1
    `).get(environmentId, step) as { id: string } | undefined;
    return row && this.findById(row.id)?.receipts.slice().reverse().find(receipt => receipt.step === step && typeof receipt.result?.commitSha === 'string');
  }

  /** Older clients did not retain teardown IDs. Their attempted plans still contain the exact provider IDs. */
  unfinishedGoogleTeardowns(projectId: string, environmentId: string, googleProject: string, region: string): Run[] {
    const rows = getDb().prepare(`
      WITH attempts AS (
        SELECT a.rowid AS attempt, p.id, a.receipts FROM runs a JOIN runs p ON p.id = json_extract(a.plan, '$.planRunId')
        WHERE a.type = 'apply' AND a.project_id = ? AND a.environment_id = ?
          AND p.type = 'plan' AND p.environment_id = a.environment_id AND p.project_id = a.project_id
          AND json_extract(p.plan, '$.engine.teardown') = 1 AND json_extract(p.plan, '$.engine.gcpProjectId') = ?
          AND json_extract(p.plan, '$.engine.region') = ?
          AND NOT (a.status = 'blocked' AND json_array_length(a.receipts) = 1 AND json_extract(a.receipts, '$[0].status') IS 'blocked'
            AND COALESCE(a.error, '') GLOB 'Requires explicit confirmation: pass confirmActions:*')
      )
      SELECT DISTINCT p.* FROM attempts t JOIN runs p ON p.id = t.id
      WHERE json_type(p.plan, '$.engine.teardownResourceIds') IS NULL AND t.attempt >
        (SELECT COALESCE(MAX(done.attempt), 0) FROM attempts done, json_each(done.receipts) r
         WHERE json_extract(r.value, '$.step') = 'cleanup:leftovers' AND json_extract(r.value, '$.status') = 'success')
    `).all(projectId, environmentId, googleProject, region) as Record<string, unknown>[];
    return rows.map(row => this.mapRow(row));
  }

  infrastructureAccessHistory(projectId: string, environmentId: string, environmentName: string) {
    const db = getDb();
    const scope = `p.type = 'plan' AND p.project_id = ? AND p.environment_id = ?
      AND json_extract(p.plan, '$.scope') = 'infrastructure-engine'
      AND json_extract(p.plan, '$.environmentName') = ?`;
    const args = [projectId, environmentId, environmentName];
    const plan = db.prepare(`SELECT p.id FROM runs p WHERE ${scope}
      ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1`).get(...args) as { id: string } | undefined;
    const apply = db.prepare(`SELECT a.* FROM runs a JOIN runs p ON p.id = json_extract(a.plan, '$.planRunId')
      AND p.project_id = a.project_id AND p.environment_id = a.environment_id
      WHERE a.type = 'apply' AND ${scope} AND (? = 0 OR a.status = 'succeeded')
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`);
    const attempt = (successful: boolean) => {
      const row = apply.get(...args, Number(successful)) as Record<string, unknown> | undefined;
      return row && this.mapRow(row);
    };
    const latest = attempt(false);
    return { planId: plan?.id, latest, successful: latest?.status === 'succeeded' ? latest : attempt(true) };
  }

  findSuccessfulApplyForStep(projectId: string, environmentId: string, step: string): Run | null {
    const row = getDb().prepare(`
      SELECT runs.* FROM runs WHERE project_id = ? AND environment_id = ?
        AND type = 'apply' AND status = 'succeeded'
        AND EXISTS (SELECT 1 FROM json_each(runs.receipts) WHERE json_extract(value, '$.step') = ?
          AND json_extract(value, '$.status') = 'success')
      ORDER BY created_at DESC LIMIT 1
    `).get(projectId, environmentId, step) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  /** Durable release provenance must not expire behind unrelated recent activity. */
  findSuccessfulReleases(projectId: string, environmentIds: readonly string[]): Run[] {
    if (environmentIds.length === 0) return [];
    const rows = getDb().prepare(`
      SELECT * FROM runs
      WHERE project_id = ?
        AND environment_id IN (${environmentIds.map(() => '?').join(', ')})
        AND type = 'apply'
        AND status = 'succeeded'
      ORDER BY created_at DESC
    `).all(projectId, ...environmentIds) as Record<string, unknown>[];
    return rows.map((row) => this.mapRow(row)).filter((run) => run.receipts.some((receipt) => receipt.status === 'success' && receipt.step.startsWith('release:')));
  }

  findRecent(limit = 20): Run[] {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    return rows.map((row) => this.mapRow(row));
  }

  findByStatus(status: RunStatus): Run[] {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM runs WHERE status = ? ORDER BY created_at DESC').all(status) as Record<string, unknown>[];
    return rows.map((row) => this.mapRow(row));
  }

  updateStatus(id: string, status: RunStatus, error?: string): Run | null {
    const db = getDb();
    const now = new Date().toISOString();

    if (status === 'running') {
      db.prepare(`
        UPDATE runs SET status = ?, started_at = ? WHERE id = ?
      `).run(status, now, id);
    } else if (status === 'succeeded' || status === 'failed' || status === 'pending' || status === 'blocked' || status === 'cancelled') {
      db.prepare(`
        UPDATE runs SET status = ?, error = ?, completed_at = ? WHERE id = ?
      `).run(status, error ?? null, now, id);
    } else {
      db.prepare(`
        UPDATE runs SET status = ? WHERE id = ?
      `).run(status, id);
    }

    return this.findById(id);
  }

  addReceipt(id: string, receipt: RunReceipt): Run | null {
    const db = getDb();
    const existing = this.findById(id);
    if (!existing) return null;

    const receipts = [...existing.receipts, receipt];
    db.prepare(`
      UPDATE runs SET receipts = ? WHERE id = ?
    `).run(JSON.stringify(receipts), id);

    return this.findById(id);
  }

  updatePlan(id: string, plan: Record<string, unknown>): Run | null {
    const db = getDb();
    return db.transaction(() => {
      db.prepare('UPDATE runs SET plan = ? WHERE id = ?').run(JSON.stringify(plan), id);
      const run = this.findById(id);
      if (run && isSavedPlan(run)) writeRunPlanReport(run);
      return run;
    })();
  }

  /** Preserve other plan fields, including frozen inputs, when the command finishes its review. */
  updatePlanReview(id: string, review: {
    actions?: PlanAction[];
    reviewBlockers: string[];
    dnsBlockers?: Array<{ category: 'prerequisite'; provider: string; reason: string; actionIds?: string[] }>;
  }): void {
    getDb().transaction(() => {
      const run = this.findById(id);
      if (run && isSavedPlan(run)) {
        this.updatePlan(id, { ...run.plan, ...review });
      } else if (review.dnsBlockers?.length) {
        throw new Error(`Saved plan ${id} could not be updated with DNS blockers.`);
      }
    }).immediate();
  }

  /** Read and export one exact saved plan without racing a revision to its actions. */
  planReport(id: string, regenerate = false): { htmlPath: string; cloudTarget?: ReportCloudTarget } | undefined {
    return getDb().transaction(() => {
      const run = this.findById(id);
      if (!run || !isSavedPlan(run)) return undefined;
      const cloudTarget = savedPlanCloudTarget(run);
      const htmlPath = runPlanReportPath(id);
      const saved = !regenerate && lstatSync(htmlPath, { throwIfNoEntry: false })?.isFile() ? { htmlPath } : writeRunPlanReport(run);
      return { ...saved, ...(cloudTarget && { cloudTarget }) };
    }).immediate();
  }

  /** The cloud account one saved plan changes, so its apply result can name the same target. */
  planCloudTarget(id: string): ReportCloudTarget | undefined {
    const run = this.findById(id);
    return run && isSavedPlan(run) ? savedPlanCloudTarget(run) : undefined;
  }

  private mapRow(row: Record<string, unknown>): Run {
    return {
      id: row.id as string,
      projectId: row.project_id as string,
      environmentId: row.environment_id as string,
      type: row.type as string,
      status: row.status as RunStatus,
      plan: parseJsonColumn(runPlanColumnSchema, row.plan, `runs.plan (${row.id})`) as Run['plan'],
      receipts: parseJsonColumn(runReceiptsColumnSchema, row.receipts, `runs.receipts (${row.id})`) as RunReceipt[],
      error: row.error as string | null,
      startedAt: row.started_at ? new Date(row.started_at as string) : null,
      completedAt: row.completed_at ? new Date(row.completed_at as string) : null,
      createdAt: new Date(row.created_at as string),
    };
  }
}
