import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { PlanFieldDiff } from '../../domain/plan/plan.types.js';
import { reviewGitHubFile } from '../../domain/services/github-file-review.js';
import { reviewRecord } from './local-review-files.js';

const operation = 'githubInfrastructurePullRequest';
const sha256 = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const workflowField = /^file:(\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}\.ya?ml)$/;

interface Comparison { entry: unknown; desired: string; beforeHash: string }

function legacyComparisons(diff: unknown[], metadata: Record<string, unknown>): Map<string, Comparison> {
  const comparisons = new Map<string, Comparison>();
  if (!Array.isArray(metadata.desiredFiles)) return comparisons;
  const desired = metadata.desiredFiles.map(reviewRecord);
  const reviewed = reviewRecord(metadata.reviewedFileHashes);
  for (const entry of diff) {
    const { field, from, to } = reviewRecord(entry);
    if (from !== 'Existing file' || typeof field !== 'string' || typeof to !== 'string'
        || !/^Changes [a-z ,]+$/.test(to) || !to.slice('Changes '.length).split(', ').includes('job steps')) continue;
    const file = workflowField.exec(field)?.[1];
    if (!file) continue;
    const matches = desired.filter(item => item.path === file);
    const content = matches[0]?.content, beforeHash = reviewed[file];
    if (matches.length !== 1 || typeof content !== 'string' || Buffer.byteLength(content) > 512_000
        || typeof beforeHash !== 'string' || !/^[a-f0-9]{64}$/.test(beforeHash)
        || beforeHash === matches[0]?.hash || sha256(content) !== matches[0]?.hash) continue;
    comparisons.set(file, { entry, desired: content, beforeHash });
  }
  return comparisons;
}

/** Recover only the exact before bytes for older plans that saved a hash and a broad job-steps summary. */
export function savedWorkflowReviewActions(db: Database.Database, runId: string, actions: unknown): unknown {
  if (!Array.isArray(actions)) return actions;
  return actions.map(value => {
    const action = reviewRecord(value), metadata = reviewRecord(action.metadata), resource = reviewRecord(action.resource);
    const repository = metadata.repository;
    if (metadata.operation !== operation || resource.provider !== 'github' || resource.kind !== 'repo'
        || typeof repository !== 'string' || repository !== resource.name || !Array.isArray(action.diff)) return value;
    const needed = legacyComparisons(action.diff, metadata);
    if (!needed.size) return value;

    // Consider at most 32 earlier plans for this owner, preferring the same environment.
    // Keep unrelated private payloads out of the result set. A hash asserted by an older plan
    // is only a search key; hash its actual content against the current plan before comparing.
    const hashes = Object.fromEntries([...needed].map(([file, comparison]) => [file, comparison.beforeHash]));
    const rows = db.prepare<{runId: string; operation: string; repository: string; hashes: string}, {file: string; content: string}>(`
      WITH recent AS MATERIALIZED (
        SELECT older.rowid AS rid FROM runs current
        JOIN environments target ON target.id=current.environment_id AND target.project_id=current.project_id
        JOIN runs older ON older.project_id=current.project_id
        JOIN environments prior ON prior.id=older.environment_id AND prior.project_id=older.project_id
        WHERE current.id=@runId AND older.type='plan' AND older.rowid<current.rowid
        ORDER BY (older.environment_id=current.environment_id) DESC, older.rowid DESC LIMIT 32
      ), native AS (
        SELECT CASE WHEN json_valid(r.plan) THEN r.plan END AS document FROM recent JOIN runs r ON r.rowid=recent.rid
      )
      SELECT w.key AS file, f.value->>'$.content' AS content FROM native
      CROSS JOIN json_each(document, '$.actions') a
      CROSS JOIN json_each(CASE WHEN a.type='object' THEN a.value END, '$.metadata.desiredFiles') f
      CROSS JOIN json_each(@hashes) w
      WHERE document->>'$.kind'='hv_plan' AND a.type='object' AND f.type='object'
        AND a.value->>'$.metadata.operation'=@operation AND a.value->>'$.resource.kind'='repo'
        AND a.value->>'$.resource.provider'='github' AND a.value->>'$.metadata.repository'=@repository COLLATE NOCASE
        AND a.value->>'$.resource.name'=@repository COLLATE NOCASE
        AND f.value->>'$.path'=w.key AND f.value->>'$.hash'=w.value
        AND json_type(f.value,'$.content')='text' AND length(CAST(f.value->>'$.content' AS BLOB))<=512000
    `).iterate({ runId, operation, repository, hashes: JSON.stringify(hashes) });
    const changes = new Map<unknown, PlanFieldDiff>();
    for (const { file, content } of rows) {
      const comparison = needed.get(file);
      if (!comparison || sha256(content) !== comparison.beforeHash) continue;
      changes.set(comparison.entry, reviewGitHubFile(file, content, comparison.desired));
      needed.delete(file);
      if (!needed.size) break;
    }
    return changes.size ? { ...action, diff: action.diff.map(entry => changes.get(entry) ?? entry) } : value;
  });
}
