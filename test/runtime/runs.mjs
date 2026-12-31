import assert from 'node:assert/strict';
import { ProjectRepository } from '../../.build/runtime-source/adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../.build/runtime-source/adapters/db/repositories/environment.repository.js';
import { INTERRUPTED_APPLY, RunRepository } from '../../.build/runtime-source/adapters/db/repositories/run.repository.js';

// Exercise the shipping run writer against the same isolated database and
// persistent MCP process as connection discovery. Never execute a plan.
export async function checkRuns(db, client, call) {
  const tool = (await client.listTools()).tools.find(t => t.name === 'hv_runs');
  assert.equal(tool?.annotations?.readOnlyHint, true, 'hv_runs must be read-only');
  assert.deepEqual(tool.inputSchema.required.toSorted(), ['action', 'env', 'project']);
  assert.equal(tool.inputSchema.oneOf, undefined);
  assert.equal(tool.inputSchema.properties.planId.pattern, tool.inputSchema.properties.runId.pattern);
  assert.equal(tool.inputSchema.properties.waitSeconds.maximum, 45);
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
  const follow = (runId, afterReceipt) => ({
    command: 'hv_runs', input: { ...progress(runId), afterReceipt, waitSeconds: 25 },
  });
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
    const active = status === 'running' || (status === 'pending' && !run.completedAt);
    assert.equal(snapshot.result.ok, true);
    assert.deepEqual(snapshot.result.data, {
      ...details, runId, receiptCount: receipts.length, ...(receipts.length && { lastStep: receipts.at(-1) }),
      ...(active && { suggestedCall: follow(id, receipts.length) }),
    });
    assert.deepEqual(snapshot.result.agentInstruction, active ? undefined : result.agentInstruction);
    const text = snapshot.mcp.content[0].text;
    assert(text.includes(status) && text.includes(`Receipt count · ${receipts.length}`));
    assert.equal(text.match(/Step \d+ ·/g)?.length ?? 0, receipts.length ? 1 : 0);
    const last = receipts.at(-1);
    if (last) assert(text.includes(`Step ${last.stepNumber} · ${last.status} · ${last.timestamp}`));
    if (active) {
      assert.match(text, /wait.*do not restart/i);
      assert(text.includes(JSON.stringify(snapshot.result.data.suggestedCall)), 'missing exact follow-up call');
    } else if (result.agentInstruction) assert(text.includes(result.agentInstruction.message));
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
  const track = { action: 'progress', project: 'store', env: 'prod', planId: plan.id };
  const missing = await call('runs', track);
  assert.deepEqual(missing.result.data, { project: 'store', environment: 'prod', status: 'no_apply_recorded' });
  assert.equal(missing.result.agentInstruction.action, 'stop_and_report');
  assert.match(missing.mcp.content[0].text, /unknown.*do not retry/i);
  const reserve = () => {
    const result = runs.reserveApply({ ...scope, planRunId: plan.id, environmentName: environment.name, specRevision: 1 });
    assert(result.reserved);
    return result.run.id;
  };
  const first = reserve();
  const watching = (await call('runs', track)).result.data;
  assert.equal(watching.runId, first);
  assert.deepEqual(watching.suggestedCall, follow(first, 0));
  receipt(first, 'release', 'success');
  const changed = (await call('runs', watching.suggestedCall.input)).result.data;
  assert.deepEqual(changed.suggestedCall, follow(first, 1));
  runs.updateStatus(first, 'failed');
  const next = reserve();
  const ended = (await call('runs', changed.suggestedCall.input)).result;
  assert.equal(ended.data.runId, first);
  assert.equal(ended.data.status, 'failed');
  assert.equal(ended.data.suggestedCall, undefined);
  assert.equal(ended.agentInstruction.action, 'stop_and_report');
  assert.equal((await call('runs', track)).result.data.runId, next);
  // Recreate historical databases that allowed another attempt after
  // interruption. New reservations reject that replay.
  db.prepare('UPDATE runs SET error = ? WHERE id = ?').run(INTERRUPTED_APPLY, first);
  receipt(next, 'release', 'pending');
  receipt(next, 'release', 'pending');
  receipt(next, 'release', 'success');
  runs.updateStatus(next, 'succeeded');
  await read(next, 'succeeded', [[1, 'pending'], [1, 'pending'], [1, 'success']]);
  await read(first, 'failed', [[1, 'success']], true);
  const completed = (await call('runs', { ...progress(next), waitSeconds: 0, afterReceipt: 3 })).result;
  assert.deepEqual((await call('runs', { ...track, waitSeconds: 45 })).result, completed);
  const link = db.prepare('SELECT plan FROM runs WHERE id = ?').get(next).plan;
  const relink = db.prepare('UPDATE runs SET plan = ? WHERE id = ?');
  relink.run(`{"planRunId":"${deploy.id}","planRunId":"${plan.id}"}`, next);
  await refused(track, 'UNSUPPORTED');
  relink.run(link, next);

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
  const engineSegment = 'opentofu:fixture-secret';
  const engineStep = (step, outcomes) => ({ ...history[2], step, result: { engineSegment, outcomes } });
  const engineAction = (id, addresses) => ({
    id, type: 'update', metadata: { engineSegment: { engine: 'opentofu', id: engineSegment, planDigest: 'fixture', addresses } },
  });
  const sibling = engineStep('worker', { 'other.worker': 'succeeded' });
  for (const [a, b] of [
    ['aws_ecs_task_definition.web', 'aws_ecs_service.web'],
    ['azurerm_container_app.worker', 'azurerm_container_app_job.worker_fallback'],
    ['google_cloud_run_v2_service.web', 'google_cloud_run_v2_service_iam_member.web_public'],
  ]) {
    runs.updatePlan(plan.id, { actions: [engineAction('engine', [a, b]), engineAction('worker', ['other.worker'])] });
    const web = engineStep('engine', { [b]: 'succeeded', [a]: 'succeeded' });
    replaceReceipts(next, [sibling, web]);
    await read(next, 'succeeded', [[1, 'success'], [2, 'success']]);
    assert.equal((await call('runs', track)).result.data.status, 'succeeded');
    const bare = { step: 'engine', timestamp: web.timestamp, status: 'skipped' };
    for (const outcomes of [
      { [a]: 'succeeded' }, { [a]: 'succeeded', 'untrusted-marker': 'succeeded' },
      { [a]: 'succeeded', [b]: 'succeeded', extra: 'succeeded' },
      ...['failed', 'unknown', 'not_started'].map(outcome => ({ [a]: 'succeeded', [b]: outcome })),
    ]) {
      replaceReceipts(next, [sibling, engineStep('engine', outcomes)]);
      await refused(get(next), 'UNSUPPORTED');
      await refused(progress(next), 'UNSUPPORTED');
      await refused(track, 'UNSUPPORTED');
    }
    for (const records of [[], [web], [web, sibling, sibling], [web, { ...sibling, status: 'skipped' }],
      [bare, web, sibling], [web, sibling, bare], [web, sibling, { ...bare, step: 'extra', result: { outcomes: null } }],
      [web, { ...sibling, result: { ...sibling.result, engineSegment: 'other' } }]]) {
      replaceReceipts(next, records);
      await refused(track, 'UNSUPPORTED');
    }
  }
  runs.updatePlan(plan.id, { actions: [{ id: 'unchanged', type: 'noop' }] });
  replaceReceipts(next, [sibling]);
  await refused(get(next), 'UNSUPPORTED');
  replaceReceipts(next, []);
  await read(next, 'succeeded', []);
  db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = ?").run(plan.id);
  await read(next, 'succeeded', []);
  db.prepare("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(plan.id);
  for (const bad of [null, 'null', '[]', '{"planRunId":1}', Buffer.from('{}')]) {
    relink.run(bad, next);
    await refused(get(next), 'UNSUPPORTED');
  }
  relink.run(link, next);
  for (const bad of ['null', '{"actions":null}', '{"actions":[{"id":"web","metadata":null}]}',
    '{"actions":[{"id":"web","metadata":{"engineSegment":null}}]}']) {
    relink.run(bad, plan.id);
    await refused(get(next), 'UNSUPPORTED');
  }
  runs.updatePlan(plan.id, plan.plan);
  replaceReceipts(next, history);

  for (const [status, step] of [['pending', 'pending'], ['cancelled', 'skipped'], ['blocked', 'blocked'], ['failed', 'failure']]) {
    const { id } = runs.create({ ...scope, type: 'deploy' });
    runs.updateStatus(id, 'running');
    receipt(id, 'release', step);
    runs.updateStatus(id, status);
    await read(id, status, [[1, step]]);
  }
  const input = get(next);
  for (const patch of [{ waitSeconds: -1 }, { waitSeconds: 46 }, { waitSeconds: null },
    { waitSeconds: 1.5 }, { afterReceipt: null }, { afterReceipt: -1 }, { planId: plan.id }, { runId: undefined }]) {
    await refused({ ...progress(next), ...patch }, 'VALIDATION');
  }
  for (const patch of [{ afterReceipt: 0 }, { planId: 'fixture-secret' }, { action: 'get' }]) {
    await refused({ ...track, ...patch }, 'VALIDATION');
  }
  await refused({ ...input, waitSeconds: 0 }, 'VALIDATION');
  await refused({ ...input, afterReceipt: 0 }, 'VALIDATION');
  for (const patch of [{ project: undefined }, { env: undefined }, { runId: undefined }, { action: undefined },
    { action: 'mark-interrupted' }, { confirmStopped: true }, { planId: plan.id }, { runId: 'fixture-secret' }, { evn: 'prod' }]) {
    await refused({ ...input, ...patch }, 'VALIDATION');
  }
  const absent = await refused(get('aaaaaaaa-bbbb-4ccc-8ddd-000000000001'), 'NOT_FOUND');
  for (const patch of [{ project: 'other' }, { env: 'stage' }, { planId: next }]) {
    assert.deepEqual(await refused({ ...track, ...patch }, 'NOT_FOUND'), absent);
  }
  for (const patch of [{ project: 'other' }, { env: 'stage' }, { runId: plan.id }]) {
    assert.deepEqual(await refused({ ...input, ...patch }, 'NOT_FOUND'), absent);
    assert.deepEqual(await refused({ ...progress(next), ...patch }, 'NOT_FOUND'), absent);
  }
  // SQLite checks the two foreign keys separately. Both rows can exist but
  // belong to different projects, even when their environment names match.
  db.prepare('UPDATE runs SET environment_id = ? WHERE id = ?').run(foreign.id, next);
  assert.deepEqual(await refused(input, 'NOT_FOUND'), absent);
  assert.equal((await call('runs', track)).result.data.runId, first);
  db.prepare('UPDATE runs SET environment_id = ? WHERE id = ?').run(environment.id, next);
  db.prepare('UPDATE runs SET project_id = ? WHERE id = ?').run(other.id, plan.id);
  assert.deepEqual(await refused(track, 'NOT_FOUND'), absent);
  await refused(get(next), 'UNSUPPORTED');
  db.prepare('UPDATE runs SET project_id = ? WHERE id = ?').run(project.id, plan.id);
  db.prepare('UPDATE runs SET status = CAST(status AS BLOB) WHERE id = ?').run(next);
  await refused(input, 'UNSUPPORTED');
  db.prepare("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(next);
  receipt(next, 'other', 'pending');
  await refused(input, 'UNSUPPORTED');
  await refused(progress(next), 'UNSUPPORTED');
  await refused(track, 'UNSUPPORTED');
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
