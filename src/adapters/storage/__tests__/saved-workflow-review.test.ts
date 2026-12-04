import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startLocalReviewServer } from '../../../application/local-review-server.js';
import { EnvironmentRepository } from '../../db/repositories/environment.repository.js';
import { ProjectRepository } from '../../db/repositories/project.repository.js';
import { ProjectSpecRepository } from '../../db/repositories/spec.repository.js';
import { RunRepository } from '../../db/repositories/run.repository.js';
import { getDb, SqliteAdapter } from '../../db/sqlite.adapter.js';
import { LocalReviewCatalog } from '../local-review-catalog.js';
import { reviewDigest } from '../review-authorization.js';

const repository = 'example/archived-workflows';
const file = '.github/workflows/review.yml';
const before = 'jobs:\n  check:\n    steps:\n      - uses: openai/codex-action@v1\n        with:\n          prompt: private-workflow-input\n';
const after = before.replace('@v1', '@306c6a196a99dcc6582530c396a19d2672d5e9ec # v1');
const comment = '306c6a1';
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const owner = (name: string) => {
  const project = new ProjectRepository().create({ name, gitRemoteUrl: 'https://github.com/' + repository });
  const environment = new EnvironmentRepository().create({ projectId: project.id, name: 'prod' });
  new ProjectSpecRepository().insert(project.id, 1, {});
  return { projectId: project.id, environmentId: environment.id };
};

function savedPlan(scope: ReturnType<typeof owner>, content: string, options: {
  path?: string; repository?: string; claimedHash?: string; existing?: string;
} = {}) {
  const name = options.repository ?? repository, workflow = options.path ?? file;
  const action = {
    id: 'repo:github-infrastructure-pr', type: options.existing ? 'update' : 'noop', verified: true,
    reason: 'Publish the reviewed repository files.', resource: { provider: 'github', kind: 'repo', name },
    diff: options.existing ? [{ field: 'file:' + workflow, from: 'Existing file', to: 'Changes job steps' }] : [],
    metadata: { operation: 'githubInfrastructurePullRequest', repository: name,
      desiredFiles: [{ path: workflow, content, hash: options.claimedHash ?? hash(content) }],
      reviewedFileHashes: { [workflow]: hash(options.existing ?? content) } },
  };
  const plan = { kind: 'hv_plan', scope: 'full', environmentName: 'prod', specRevision: 1, observedFingerprint: null, actions: [action] };
  const id = randomUUID(), now = new Date().toISOString();
  // Insert native records as written by an older build, without running today's report generator.
  getDb().prepare(`INSERT INTO runs(id, project_id, environment_id, type, status, plan, created_at)
    VALUES (?, ?, ?, 'plan', 'succeeded', ?, ?)`).run(id, scope.projectId, scope.environmentId, JSON.stringify(plan), now);
  return { id, plan };
}

describe('reviewing a workflow plan saved before dependency comments existed', () => {
  let dir: string, scope: ReturnType<typeof owner>, catalog: LocalReviewCatalog;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-archived-workflow-'));
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(dir, 'hypervibe.db')).migrate();
    scope = owner('Example');
    catalog = new LocalReviewCatalog(dir);
  });
  afterEach(() => { SqliteAdapter.resetInstance(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('shows the exact change on the decision page, its friendly link, the full report and the regenerated export', async () => {
    savedPlan(scope, before);
    const malformed = savedPlan(scope, before);
    getDb().prepare('UPDATE runs SET plan=? WHERE id=?').run(JSON.stringify({ kind: 'hv_plan',
      actions: ['unreadable action', { ...malformed.plan.actions[0], metadata: {
        ...malformed.plan.actions[0].metadata, desiredFiles: ['unreadable file'],
      } }] }), malformed.id);
    const { id, plan } = savedPlan(scope, after, { existing: before });
    const digest = reviewDigest('run', scope.projectId, scope.environmentId, id, plan);
    expect(JSON.stringify(catalog.list())).not.toContain(comment);
    expect(catalog.get(id)?.approval?.digest).toBe(digest);
    fs.mkdirSync(path.join(dir, 'reports'));
    fs.writeFileSync(path.join(dir, 'reports', 'latest-plan.html'), '<meta name="hypervibe-plan-id" content="' + id + '">');
    const capability = 'a'.repeat(48);
    const server = await startLocalReviewServer({ port: 0, capability, dataDir: dir });
    try {
      const repo = new RunRepository();
      const exported = fs.readFileSync(repo.planReport(id, true)!.htmlPath, 'utf8');
      for (const link of [id, 'latest-plan.html', id + '/report', 'latest-plan.html/report']) {
        const response = await fetch(server.origin + '/v/' + capability + '/r/' + link);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html.includes(comment), link).toBe(true);
        if (!link.endsWith('/report')) expect(html.indexOf(comment)).toBeLessThan(html.indexOf('id="approval"'));
        expect(html).not.toContain('private-workflow-input');
      }
      expect(exported.includes(comment)).toBe(true);
      expect(exported).not.toContain('private-workflow-input');
      expect(repo.findById(id)?.plan).toEqual(plan);
      expect(fs.existsSync(path.join(dir, 'local-reviews.sqlite'))).toBe(false);
    } finally { await server.close(); }
  });

  it('keeps the original summary for other owners, repositories, paths, changed bytes and invalid desired hashes', () => {
    const other = owner('Other owner');
    savedPlan(other, before);
    savedPlan({ projectId: scope.projectId, environmentId: other.environmentId }, before);
    savedPlan(scope, before, { repository: 'example/different-repo' });
    savedPlan(scope, before, { path: '.github/workflows/different.yml' });
    savedPlan(scope, after, { claimedHash: hash(before) });
    const { id, plan } = savedPlan(scope, after, { existing: before });
    const item = catalog.get(id);
    expect(item?.report?.actions[0].repositoryFiles).toEqual([{ path: file, comments: ['Changes job steps'] }]);
    expect(item?.approval?.digest).toBe(reviewDigest('run', scope.projectId, scope.environmentId, id, plan));
    savedPlan(scope, before);
    const forged = savedPlan(scope, after, { existing: before, claimedHash: hash(before) });
    expect(JSON.stringify(catalog.get(forged.id))).not.toContain(comment);
  });

  it('retains an existing approval if an earlier workflow snapshot is no longer available', () => {
    const previous = savedPlan(scope, before);
    const { id, plan } = savedPlan(scope, after, { existing: before });
    const digest = reviewDigest('run', scope.projectId, scope.environmentId, id, plan);
    const approval = catalog.approve(id, digest).approval;
    expect(approval?.approvedAt).toBeTruthy();
    getDb().prepare('UPDATE runs SET plan=? WHERE id=?').run('{"kind":"unrelated"}', previous.id);
    const reopened = catalog.get(id);
    expect(reopened?.approval).toEqual(approval);
    expect(reopened?.status).toBe('Approved');
    expect(reopened?.report?.actions[0].repositoryFiles).toEqual([{ path: file, comments: ['Changes job steps'] }]);
  });
});
