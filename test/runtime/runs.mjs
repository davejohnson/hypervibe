import assert from 'node:assert/strict';
import { ProjectRepository } from '../../.build/runtime-source/adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../.build/runtime-source/adapters/db/repositories/environment.repository.js';
import { INTERRUPTED_APPLY, RunRepository } from '../../.build/runtime-source/adapters/db/repositories/run.repository.js';

// Exercise the shipping run writer against the same isolated database and
// persistent MCP process as connection discovery. Never execute a plan.
export async function checkRuns(db, client, call) {
  const tool = (await client.listTools()).tools.find(t => t.name === 'hv_runs');
  assert.equal(tool?.annotations?.readOnlyHint, true, 'hv_runs must be read-only');
  assert.deepEqual(tool.inputSchema.required.toSorted(), ['action', 'env', 'project', 'runId']);
  assert.deepEqual(tool.inputSchema.properties.action.enum, ['get', 'progress']);

  const projects = new ProjectRepository();
  const environments = new EnvironmentRepository();
  const runs = new RunRepository();
  const project = projects.create({ name: 'store' });
  const environment = environments.importRecorded({ projectId: project.id, name: 'prod' });
  const other = projects.create({ name: 'other' });
  const foreign = environments.importRecorded({ projectId: other.id, name: 'prod' });
  environments.importRecorded({ projectId: project.id, name: 'stage' });
  const scope = { projectId: project.id, environmentId: environment.id };
  const get = runId => ({ action: 'get', project: 'store', env: 'prod', runId });
  const progress = runId => ({ ...get(runId), action: 'progress' });
  const receipt = (id, step, status) => runs.addReceipt(id, {
    step: 'untrusted-marker-' + step, status, timestamp: new Date().toISOString(), result: { value: 'fixture-secret' },
  });
  async function refused(input, code) {
    const { result } = await call('runs', input);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
    assert.equal(result.data, undefined);
    assert.equal(result.agentInstruction.action, 'stop_and_report');
    return result;
  }
  async function read(id, status, expected, interrupted = false) {
    const { result, mcp } = await call('runs', get(id));
    assert.equal(result.ok, true, result.error?.message);
    const saved = runs.findById(id);
    assert.equal(saved.status, status);
    const run = result.data.run;
    assert.deepEqual(run, {
      id, type: saved.type, project: project.name, environment: environment.name, status, interrupted,
      startedAt: saved.startedAt?.toISOString() ?? null, completedAt: saved.completedAt?.toISOString() ?? null,
      receipts: expected.map(([stepNumber, status], i) => ({ stepNumber, status, timestamp: saved.receipts[i].timestamp })),
    });
    assert(mcp.content[0].text.includes(status));
    if (status !== 'succeeded') {
      assert.equal(result.agentInstruction.action, 'stop_and_report');
      assert(mcp.content[0].text.includes(result.agentInstruction.message));
    } else {
      assert.equal(result.agentInstruction, undefined);
    }
    if (interrupted) assert.match(result.agentInstruction.message, /interrupted.*unknown/i);

    const snapshot = await call('runs', progress(id));
    const { receipts, id: runId, ...details } = run;
    assert.equal(snapshot.result.ok, true);
    assert.deepEqual(snapshot.result.data, {
      ...details, runId, receiptCount: receipts.length, ...(receipts.length && { lastStep: receipts.at(-1) }),
    });
    assert.deepEqual(snapshot.result.agentInstruction, result.agentInstruction);
    const text = snapshot.mcp.content[0].text;
    assert(text.includes(status) && text.includes(`Receipt count · ${receipts.length}`));
    assert.equal(text.match(/Step \d+ ·/g)?.length ?? 0, receipts.length ? 1 : 0);
    const last = receipts.at(-1);
    if (last) assert(text.includes(`Step ${last.stepNumber} · ${last.status} · ${last.timestamp}`));
    if (result.agentInstruction) assert(text.includes(result.agentInstruction.message));
    if (status === 'pending') assert.match(text, run.completedAt ? /ended with an unknown outcome/ : /no recorded completion/);
  }

  const deploy = runs.create({ ...scope, type: 'deploy', plan: { log: 'fixture-secret' } });
  await read(deploy.id, 'pending', []);
  runs.updateStatus(deploy.id, 'running');
  receipt(deploy.id, 'build', 'success');
  await read(deploy.id, 'running', [[1, 'success']]);
  db.exec('BEGIN IMMEDIATE');
  runs.updateStatus(deploy.id, 'succeeded');
  const uncommitted = await call('runs', get(deploy.id));
  assert.equal(uncommitted.result.data.run.status, 'running');
  db.exec('ROLLBACK');
  runs.updateStatus(deploy.id, 'failed', 'fixture-secret');
  // A late success from a sibling must never replace a failed run's status.
  receipt(deploy.id, 'release', 'success');
  await read(deploy.id, 'failed', [[1, 'success'], [2, 'success']]);

  const plan = runs.create({ ...scope, type: 'plan' });
  runs.updateStatus(plan.id, 'succeeded');
  const reserve = () => {
    const result = runs.reserveApply({ ...scope, planRunId: plan.id, environmentName: environment.name, specRevision: 1 });
    assert(result.reserved);
    return result.run.id;
  };
  const first = reserve();
  receipt(first, 'release', 'success');
  runs.updateStatus(first, 'failed');
  const next = reserve();
  // Recreate historical databases that allowed another attempt after
  // interruption. New reservations reject that replay.
  db.prepare('UPDATE runs SET error = ? WHERE id = ?').run(INTERRUPTED_APPLY, first);
  receipt(next, 'release', 'pending');
  receipt(next, 'release', 'pending');
  receipt(next, 'release', 'success');
  runs.updateStatus(next, 'succeeded');
  await read(next, 'succeeded', [[1, 'pending'], [1, 'pending'], [1, 'success']]);
  await read(first, 'failed', [[1, 'success']], true);

  // A native release saves intent, then the provider's acknowledgment,
  // then the outcome for that same commit and deployment.
  const releasePlan = runs.create({ ...scope, type: 'plan', plan: { scope: 'native-commit-release' } });
  runs.updateStatus(releasePlan.id, 'succeeded');
  const release = runs.reserveApply({ ...scope, planRunId: releasePlan.id, environmentName: 'prod', specRevision: 1 });
  assert(release.reserved);
  const releaseId = release.run.id;
  const target = {
    projectId: 'fixture-secret', environmentId: 'env', serviceId: 'service', repo: 'org/store', branch: 'main',
    commitSha: 'a'.repeat(40), releaseFingerprint: 'b'.repeat(64),
  };
  const acknowledged = { ...target, deploymentId: 'untrusted-marker' };
  const step = 'native-release:web';
  for (const [status, result] of [['pending', target], ['pending', acknowledged], ['success', acknowledged]]) {
    runs.addReceipt(releaseId, { step, status, timestamp: new Date().toISOString(), result });
  }
  runs.updateStatus(releaseId, 'succeeded');
  await read(releaseId, 'succeeded', [[1, 'pending'], [1, 'pending'], [1, 'success']]);
  const saved = runs.findById(releaseId).receipts;
  const replaceReceipts = (id, records) => db.prepare('UPDATE runs SET receipts = ? WHERE id = ?').run(JSON.stringify(records), id);
  for (const change of [{ commitSha: undefined }, { commitSha: 'c'.repeat(40) }, { deploymentId: 'other' }, { serviceId: 'other' }]) {
    replaceReceipts(releaseId, [saved[0], saved[1], { ...saved[2], result: { ...acknowledged, ...change } }]);
    if (Object.hasOwn(change, 'commitSha') && change.commitSha === undefined) {
      assert.equal(runs.latestNativeReleaseReceipt(environment.id, step).status, 'pending');
    }
    await refused(get(releaseId), 'UNSUPPORTED');
  }
  replaceReceipts(releaseId, [saved[0], saved[1], { ...saved[2], timestamp: '2126-01-01T00:00:00Z' }]);
  await refused(get(releaseId), 'UNSUPPORTED');
  replaceReceipts(releaseId, saved);

  const history = runs.findById(next).receipts;
  for (const status of ['failure', 'blocked']) {
    replaceReceipts(next, [{ ...history[0], status }, ...history.slice(1)]);
    await refused(progress(next), 'UNSUPPORTED');
  }
  replaceReceipts(next, [history[0], { ...history[2], step: 'sibling' }]);
  await refused(progress(next), 'UNSUPPORTED');
  for (const outcome of ['succeeded', 'failed', 'unknown', 'not_started']) {
    replaceReceipts(next, [{ ...history[2], step: 'engine', result: { engineSegment: 'private', outcomes: { resource: outcome } } }]);
    if (outcome === 'succeeded') await read(next, 'succeeded', [[1, 'success']]);
    else await refused(get(next), 'UNSUPPORTED');
  }
  replaceReceipts(next, history);

  for (const [status, step] of [['pending', 'pending'], ['cancelled', 'skipped'], ['blocked', 'blocked'], ['failed', 'failure']]) {
    const { id } = runs.create({ ...scope, type: 'deploy' });
    runs.updateStatus(id, 'running');
    receipt(id, 'release', step);
    runs.updateStatus(id, status);
    await read(id, status, [[1, step]]);
  }
  const input = get(next);
  await refused({ ...progress(next), waitSeconds: 25 }, 'VALIDATION');
  await refused({ ...progress(next), afterReceipt: 3 }, 'VALIDATION');
  for (const patch of [{ project: undefined }, { env: undefined }, { runId: undefined }, { action: undefined },
    { action: 'mark-interrupted' }, { confirmStopped: true }, { planId: plan.id }, { runId: 'fixture-secret' }, { evn: 'prod' }]) {
    await refused({ ...input, ...patch }, 'VALIDATION');
  }
  const absent = await refused(get('aaaaaaaa-bbbb-4ccc-8ddd-000000000001'), 'NOT_FOUND');
  for (const patch of [{ project: 'other' }, { env: 'stage' }, { runId: plan.id }]) {
    assert.deepEqual(await refused({ ...input, ...patch }, 'NOT_FOUND'), absent);
    assert.deepEqual(await refused({ ...progress(next), ...patch }, 'NOT_FOUND'), absent);
  }
  // SQLite checks the two foreign keys separately. Both rows can exist but
  // belong to different projects, even when their environment names match.
  db.prepare('UPDATE runs SET environment_id = ? WHERE id = ?').run(foreign.id, next);
  assert.deepEqual(await refused(input, 'NOT_FOUND'), absent);
  db.prepare('UPDATE runs SET environment_id = ? WHERE id = ?').run(environment.id, next);
  db.prepare('UPDATE runs SET status = CAST(status AS BLOB) WHERE id = ?').run(next);
  await refused(input, 'UNSUPPORTED');
  db.prepare("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(next);
  receipt(next, 'other', 'pending');
  await refused(input, 'UNSUPPORTED');
  await refused(progress(next), 'UNSUPPORTED');
  db.prepare("UPDATE runs SET receipts = ? WHERE id = ?").run('[{"status":"untrusted-marker"}]', next);
  await refused(input, 'UNSUPPORTED');
  // Exercise the pre-Git-remote project table on the same saved history.
  db.exec(`DELETE FROM schema_migrations WHERE version > 3;
    DROP INDEX idx_runs_running_apply_environment;
    DROP INDEX idx_runs_succeeded_apply_plan;
    ALTER TABLE projects DROP COLUMN git_remote_url;`);
  await read(first, 'failed', [[1, 'success']], true);
  db.exec('ALTER TABLE runs ADD COLUMN future TEXT');
  await refused(get(first), 'UNSUPPORTED');
}
