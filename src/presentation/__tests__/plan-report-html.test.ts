import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makePlanReport, planIdInSavedReport, type PlanReport, type PlanReportAction } from '../../domain/plan/plan-report.js';
import { reviewDetail } from '../local-review.js';
import { pageShell } from '../../application/local-paste-page.js';
import { renderPlanReportHtml } from '../plan-report-html.js';
import { gcpInfrastructureNotes } from '../../domain/plan/gcp-infrastructure-notes.js';
import { buildReportMap } from '../plan-report-map.js';
import { stagedPlanNote } from '../../domain/plan/staged-plan-note.js';

const action = (id: string, name: string, extra: Partial<PlanReportAction> = {}): PlanReportAction => ({
  id, name, kind: 'project', provider: 'gcp', type: 'create', verified: true,
  requiresConfirm: false, billable: false, dataBearing: false, addresses: [], fields: [], dependsOn: [], ...extra,
});
const report = (actions: PlanReportAction[], extra: Partial<PlanReport> = {}): PlanReport => ({
  planId: 'saved-id', project: 'Example', scope: 'Project setup', blocked: [], warnings: [], actions, ...extra,
});

/** Enough further actions that the report shows its map and filters, which a plan of three or fewer leaves out. */
const filler = ['one', 'two', 'three'].map(name => action('filler:' + name, 'filler ' + name, { type: 'update' }));

/** How many action rows of one type the page lists. */
const rowsOf = (html: string, type: string) => (html.match(new RegExp(`class="action-row" data-action="[^"]*" data-type="${type}"`, 'g')) ?? []).length;

describe('standalone infrastructure plan report', () => {
  it('distinguishes two accounts on one secret from deleting the secret', () => {
    const key = 'hv-staging-shared';
    const account = 'hv-staging-worker-01234567';
    const grant = action('secret-runtime-access:' + key, key, { kind: 'secret', requiresConfirm: true,
      reason: 'On projects/123456789/secrets/' + key + ', grant Secret Accessor to serviceAccount:shared-runtime@example-project.iam.gserviceaccount.com.' });
    const html = renderPlanReportHtml(report([grant, { ...grant, id: grant.id + ':' + account, type: 'destroy', reason: undefined }, ...filler]));
    expect(rowsOf(html, 'grant')).toBe(1);
    expect(rowsOf(html, 'revoke')).toBe(1);
    expect(rowsOf(html, 'destroy')).toBe(0);
    expect(html).toContain('Allow shared-runtime to read ' + key);
    expect(html).toContain('Remove permission for ' + account + ' to read ' + key);
  });
  it('distinguishes the stored secret and its read permission, including previously saved plans', () => {
    const key = 'hv-example-api-key';
    const stored = action('secret-container:' + key, key, { kind: 'secret', type: 'noop' });
    const grant = action('secret-runtime-access:' + key, key, { kind: 'secret', requiresConfirm: true });
    const html = renderPlanReportHtml(report([stored, grant, ...filler]));
    expect(rowsOf(html, 'create')).toBe(0);
    expect(rowsOf(html, 'grant')).toBe(1);
    expect(html).toContain('<option value="grant">Grant access</option>');
    expect(html).toContain('<span class="action-name">Allow the app to read ' + key + '</span>');
    expect(html).toContain('<span class="node-title">Secret permissions</span>');
    // The stored secret already exists and nothing happens to it, so it is counted, not listed.
    expect(html).not.toContain('<span class="node-title">Secrets</span>');
    expect(html).not.toContain('data-action="' + stored.id + '"');
    expect(html).not.toContain('needs no action');
    expect(html).toContain('data-action="' + grant.id + '"');
    expect(html).not.toContain('Needs your OK');

    const mixed = renderPlanReportHtml(report([{ ...stored, type: 'create' }, { ...grant, type: 'destroy' }]));
    expect(rowsOf(mixed, 'create')).toBe(1);
    expect(rowsOf(mixed, 'revoke')).toBe(1);
    expect(mixed).toContain('<span class="action-name">Remove the app’s read permission for ' + key + '</span>');
  });

  it.each(['azure', 'aws'])('distinguishes the bundled %s app identity from a service named runtime', provider => {
    const appIdentity = action('identity:runtime', 'runtime', { kind: 'service', provider });
    const service = action('service:runtime', 'runtime', { kind: 'service', provider });
    const html = renderPlanReportHtml(report([appIdentity, service, ...filler]));
    expect(html).toContain('<span class="node-title">App identity and permissions</span>');
    expect(html).toContain('<span class="node-title">runtime</span>');
    expect(html).toContain('<span class="action-name">Create the account the app runs as</span>');
    expect(rowsOf(html, 'create')).toBe(2);
    expect(html).not.toContain('<option value="grant">');
  });

  it('groups Google Cloud setup by purpose and wires only explicit cross-group dependencies', () => {
    const api1 = action('project-setup:google_project_service:run', 'Enable run.googleapis.com');
    const api2 = action('project-setup:google_project_service:build', 'Enable cloudbuild.googleapis.com', { dependsOn: [api1.id] });
    const grant = action('project-setup:google_project_iam_member:one', 'serviceAccount:build roles/run.admin', {
      dependsOn: [api1.id, api2.id, 'unresolved-id'], addresses: ['google_project_iam_member.one'],
    });
    const bucket = action('build-source', 'Private build source bucket', { kind: 'storage' });
    const actions = [api1, api2, grant, bucket];
    const map = buildReportMap(actions);
    expect(map.groups.map(group => [group.title, group.actions.length])).toEqual([
      ['Cloud APIs', 2], ['Project permissions', 1], ['Storage', 1],
    ]);
    expect(map.edges).toEqual([{ from: 0, to: 1 }]);
    const html = renderPlanReportHtml(report(actions));
    expect(html).toContain('Cloud Run API');
    expect(html).toContain('Enable run.googleapis.com');
    expect(html).toContain('Google Cloud · 2 actions');
    expect(html).toContain('serviceAccount:build roles/run.admin');
    expect(html).not.toContain('unresolved-id');
    // A prerequisite is named like its own row; one the plan does not list is left out.
    expect(html).toContain('<a href="#action-0">Cloud Run API</a>');
    expect(html.match(/class="action-row"/g)).toHaveLength(4);
  });

  it('shows costs, data risks, blockers and warnings without asking for approval in a row', () => {
    const html = renderPlanReportHtml(report([action('db', 'Catalog', {
      type: 'replace', requiresConfirm: true, billable: true, dataBearing: true, verified: false, fields: ['size'],
    })], { blocked: ['Choose target'], warnings: ['Check backup'] }));
    expect(html).not.toContain('Needs your OK');
    for (const text of ['Replace', 'May incur charges', 'Holds data',
      'Not confirmed with the provider when this plan was made', 'Choose target', 'Check backup']) {
      expect(html).toContain(text);
    }
    expect(rowsOf(html, 'replace')).toBe(1);
    expect(rowsOf(html, 'create')).toBe(0);
  });

  it('counts proposed actions and explicitly names deletions and replacements', () => {
    const sentence = (actions: PlanReportAction[]) => /<p class="headline"><span>([^<]*)<\/span>/.exec(renderPlanReportHtml(report(actions)))?.[1];
    // A short plan lists every change, so a bare count of them is left out.
    expect(sentence([action('a', 'A'), action('b', 'B'), action('c', 'C', { type: 'update' })])).toBeUndefined();
    // Unconfirmed changes are never told together, so thirteen of them is more than the page lists.
    const dozen = Array.from({ length: 12 }, (_, index) => action('a' + index, 'A' + index, { verified: false }));
    expect(sentence([...dozen, action('z', 'Z')])).toBe('13 proposed actions.');
    expect(sentence([...dozen, action('d', 'D', { type: 'destroy' })])).toBe('13 proposed actions, including 1 removal.');
    expect(sentence([...dozen, action('r', 'R', { type: 'replace' })])).toBe('13 proposed actions, including 1 replacement.');
    expect(sentence([action('a', 'A'), action('d', 'D', { type: 'destroy' })])).toBeUndefined();
    expect(sentence([action('n', 'N', { type: 'noop' })])).toBe('No changes proposed. The to-do list can take a nap.');
    expect(sentence([])).toBe('This plan lists no actions.');
    expect(sentence([action('a', 'A'), action('n', 'N', { type: 'noop' }), action('m', 'M', { type: 'noop' })])).toBeUndefined();
  });

  it('lists only what changes, plus anything unchanged that still needs an OK', () => {
    const html = renderPlanReportHtml(report([
      action('web', 'web', { dependsOn: ['kept'] }), action('kept', 'kept', { type: 'noop' }), action('ask', 'ask', { type: 'noop', requiresConfirm: true }),
    ]));
    expect(html.match(/class="action-row"/g)).toHaveLength(2);
    expect(html).not.toContain('data-action="kept"');
    expect(html).toContain('data-action="ask"');
    // A prerequisite that is already in place is not something that still has to happen first.
    expect(html).not.toContain('Happens after');
    expect(html).not.toContain('needs no action');
    // With nothing unchanged left on the page, the filter does not offer it.
    expect(renderPlanReportHtml(report([action('web', 'web'), action('kept', 'kept', { type: 'noop' })]))).not.toContain('<option value="noop">');
  });

  it('shows no ids, engine addresses or raw timestamps, and still names its plan for the saved-review catalog', () => {
    const planId = '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10';
    const html = renderPlanReportHtml(report([action('service:web', 'web', { addresses: ['google_cloud_run_v2_service.web'], fields: ['template.containers'] })],
      { planId, createdAt: '2026-11-23T22:42:10.123Z' }));
    // The time is written for the reader's own clock, with a short readable fallback.
    expect(html).toContain('<time datetime="2026-11-23T22:42:10.123Z" data-local>Nov 23, 10:42 PM UTC</time>');
    // What a reader sees: the page without its head and without tag attributes.
    const visible = html.slice(html.indexOf('<body')).replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]*>/g, ' ');
    for (const technical of [planId, 'service:web', 'google_cloud_run_v2_service.web', 'template.containers', 'Plan ID', 'Action ID', 'Technical details', '2026-11-23T22:42']) {
      expect(visible).not.toContain(technical);
    }
    // A friendly-named copy is matched to its native report through this, so it must survive.
    expect(planIdInSavedReport(html)).toBe(planId);
    expect(planIdInSavedReport(`<div><dt>Plan ID</dt><dd>${planId}</dd></div>`)).toBe(planId);
    expect(renderPlanReportHtml(report([], { createdAt: 'not a date"><script>' }))).not.toContain('<script>not');
  });

  it('puts what needs attention in small badges beside the sentence, explained in their tooltips', () => {
    const html = renderPlanReportHtml(report([
      action('db', 'Catalog', { requiresConfirm: true, billable: true, dataBearing: true }), action('web', 'web', { billable: true }), action('key', 'key'),
      // Badges summarize a plan too long to list whole.
      ...Array.from({ length: 10 }, (_, index) => action('more' + index, 'more' + index, { verified: false })),
    ]));
    expect(html).not.toMatch(/data-badge="confirm"|flagged for confirmation/);
    expect(html).toContain('title="2 steps may incur provider charges."');
    expect(html).toContain('>2 may incur charges</span>');
    expect(html).toContain('title="1 step touches something that stores your data."');
    expect(html).not.toMatch(/class="(counts|stat|review-flags)[" ]/);
    expect(renderPlanReportHtml(report([action('key', 'key')]))).not.toContain('class="badge"');
  });

  it('explains a first-step plan and folds away what could not be checked only because the rest does not exist yet', () => {
    const note = stagedPlanNote({ environmentName: 'staging', inThisPlan: [],
      later: [{ id: 'service:web', type: 'create', resource: { kind: 'service', name: 'web', provider: 'railway' }, verified: true, reason: 'Create the service' }],
      laterSecretInputs: ['API_KEY'] })!;
    const risk = 'This environment declares no services; any previously created services will be deleted.';
    const expected = ['Could not resolve Railway environment for "staging"', 'Observation was partial; some diffs may be incomplete.',
      'Database observation failed: Railway database observation is unknown: Could not resolve Railway environment for "staging"'];
    const html = renderPlanReportHtml(report([action('environment:staging', 'staging', { kind: 'environment', provider: 'railway' })], {
      scope: 'managed-ci-bindings', warnings: [note, ...expected, risk],
    }));
    expect(html).toContain('<h3>What happens next</h3><ul><li>This plan only sets up the hosting identity.');
    expect(html).toContain('A second plan then covers the service &quot;web&quot;');
    expect(html).toContain('Websites served here will go offline');
    expect(html).toContain('<details class="notice info"><summary>Not checked yet, because this is the first step</summary>');
    expect(html).not.toContain('First step only');
    // Without the note the same lines are ordinary warnings: an existing environment that cannot be read is a real problem.
    expect(renderPlanReportHtml(report([], { scope: 'full', warnings: expected }))).toContain('Check before you approve</h3>');
  });

  it('keeps real risks visible and leaves traffic changes in the scope of their plan', () => {
    const destructive = 'This environment declares no services; any previously created services will be deleted.';
    const html = renderPlanReportHtml(report([action('domain:example.com', 'example.com', { kind: 'domain' })], {
      scope: 'infrastructure-engine', warnings: [gcpInfrastructureNotes.release, destructive, 'A new provider warning.'],
    }));
    expect(html).toContain('Websites served here will go offline');
    expect(html).toContain('A new provider warning.</li>');
    expect(html).toContain('Releasing the app is a separate step.');
    const trafficPlan = report([action('domain:example.com', 'example.com', { kind: 'domain' })], {
      scope: 'infrastructure-engine', warnings: [gcpInfrastructureNotes.release],
    });
    expect(renderPlanReportHtml(trafficPlan)).not.toContain('switching live traffic');
  });

  it('explains both connection prerequisites and preserves an unfamiliar qualification', () => {
    const qualifiedCost = 'Database: shared CPU, 0.6 GB, about US$10 a month plus storage. New databases start with 7 daily backups and 7 days of point-in-time recovery; existing backup and recovery settings are preserved. Deletion protection is off. Backup verification failed.';
    const html = renderPlanReportHtml(report([action('service:web', 'web', { kind: 'service' })], {
      scope: 'infrastructure-engine', warnings: [gcpInfrastructureNotes.release, gcpInfrastructureNotes.database, gcpInfrastructureNotes.redis, qualifiedCost],
    }));
    expect(html).toContain('creates the database login and makes the Redis address available');
    expect(html).toContain('connect your app to the database and Redis');
    expect(html).toContain('Check before you approve</h3><ul><li>' + qualifiedCost + '</li>');
    expect(html).not.toContain('Database cost and protection');
  });

  it('gives named app resources individual cards and preserves the original review order', () => {
    const db = action('database:accounts', 'accounts', { kind: 'database' });
    const web = action('service:web', 'web', { kind: 'service', dependsOn: [db.id] });
    const worker = action('service:worker', 'worker', { kind: 'service', dependsOn: [web.id] });
    const map = buildReportMap([worker, web, db]);
    expect(map.groups).toHaveLength(3);
    expect(map.edges).toEqual([{ from: 1, to: 0 }, { from: 2, to: 1 }]);
    const html = renderPlanReportHtml(report([worker, web, db, ...filler]));
    expect(html).toContain('<span class="node-title">worker</span>');
    expect(html.indexOf('<span class="action-name">Create the “worker” app service</span>')).toBeLessThan(html.indexOf('<span class="action-name">Create the “web” app service</span>'));
  });

  it('retains the empty plan and its blockers without an interactive map', () => {
    const html = renderPlanReportHtml(report([], { blocked: ['Project access required'] }));
    expect(html).toContain('No actions are recorded in this plan.');
    expect(html).toContain('Project access required');
    expect(html).not.toContain('class="map-canvas"');
  });

  it('explains how approval works when reviewing a saved project setup', () => {
    const setup = report([action('create-project', 'Google Cloud project')], { approval: 'whole-plan' });
    expect(renderPlanReportHtml(setup)).toContain('Approve the whole plan in the chat or terminal where you requested it.');
    expect(renderPlanReportHtml(report([]))).not.toContain('Approve the whole plan');
  });

  it('escapes every untrusted text boundary and embeds only its hashed script and stylesheet', () => {
    const injection = '</style></script><img src="https://invalid.example" onerror="injected()">';
    const html = renderPlanReportHtml(report([action(injection, injection, {
      kind: injection, provider: injection, dependsOn: [injection], addresses: [injection], fields: [injection], reason: injection,
    })], { project: injection, target: injection, billingAccount: injection, createdAt: injection, blocked: [injection] }));
    expect(html).not.toContain(injection);
    expect(html).toContain('&lt;/script&gt;');
    expect(html.match(/<script>/g)).toHaveLength(1);
    for (const tag of ['style', 'script']) {
      const source = html.match(new RegExp('<' + tag + '>([\\s\\S]+?)</' + tag + '>'))![1];
      expect(html).toContain(tag + "-src 'sha256-" + createHash('sha256').update(source).digest('base64') + "'");
    }
    expect(html).not.toMatch(/(?:href|src)="(?:\/\/|https?:)/);
  });
});

describe('the review page states each fact once', () => {
  const createdAt = '2026-11-26T09:59:00.000Z';
  const engine = report([action('database:postgres', 'postgres', { kind: 'database', billable: true, requiresConfirm: true, reason: 'Create the database server.' }),
    action('service:web', 'web', { kind: 'service', type: 'update', reason: 'Update the web service.' })],
  { scope: 'infrastructure-engine', project: 'billforge', environment: 'production', createdAt, cloudTarget: { provider: 'gcp', projectId: 'hv-billforge-prod-012d0f4e' },
    warnings: ['The database is created with deletion protection on.'] });
  const setup = report([action('create-project', 'Google Cloud project', { requiresConfirm: true }), action('enable-apis', 'Cloud services')],
    { scope: 'Google Cloud project setup', project: 'billforge', createdAt, cloudTarget: { provider: 'gcp', projectId: 'hv-billforge-prod-012d0f4e' }, billingAccount: 'ABCDEF-123456-ABCDEF' });
  const local = (input: PlanReport) => reviewDetail({ id: input.planId, planId: input.planId, kind: 'plan', title: input.scope, project: input.project, createdAt, report: input, details: [], aliases: [],
    status: 'Awaiting approval', approval: { digest: 'a'.repeat(64) } }, '/v/token/', '/v/token/r/saved-id', [], 'csrf-token');
  const count = (html: string, text: string) => html.split(text).length - 1;

  it('makes one decision for the whole plan and links each secret to its own evidence', () => {
    const id = 'hv-production-gcp-wor-bb14d716';
    const account = id + '@example-project.iam.gserviceaccount.com';
    const grants = ['database-url', 'anthropic-api-key', 'documents-aws-access-key-id', 'documents-aws-secret-access-key'].map(key => {
      const name = 'hv-production-gcp-' + key;
      return action('secret-runtime-access:' + name + ':' + id, name, { kind: 'secret', requiresConfirm: true,
        reason: 'On projects/123456789/secrets/' + name + ', grant Secret Accessor to serviceAccount:' + account + '.',
        fieldChanges: ['Change access from resource absent to permission to read this secret.'] });
    });
    const input = report([...grants, action('service:worker', 'worker', { kind: 'service', type: 'update' }),
      action('storage:documents', 'documents', { kind: 'storage', requiresConfirm: true, billable: true })],
    { environment: 'production-gcp', cloudTarget: { provider: 'gcp', projectId: 'example-project' } });
    const page = local(input);
    expect(count(page, '<form ')).toBe(1);
    expect(page).toContain('Approve all 6 actions');
    expect(page).not.toContain('Leave without approving');
    expect(count(page, 'href="/v/token/">Back to saved reviews</a>')).toBe(1);
    expect(page.indexOf('Back to saved reviews')).toBeGreaterThan(page.indexOf('class="plan-details"'));
    expect(page).toContain('name="digest" value="' + 'a'.repeat(64) + '"');
    expect(page).toContain('name="csrf" value="csrf-token"');
    for (const html of [page, renderPlanReportHtml(input)]) {
      const overview = html.split('class="plan-overview"')[1]?.split('</ul>')[0];
      expect(overview).toContain('Allow the worker to read 4 secrets');
      expect(overview).not.toContain(id);
      expect(html).not.toMatch(/Needs your OK|flagged for confirmation|Change access from resource absent/);
      expect(rowsOf(html, 'grant')).toBe(4);
      for (const [i, grant] of grants.entries()) {
        expect(overview).toContain('href="#action-' + i + '"');
        const row = html.split('data-action="' + grant.id + '"')[1]?.split('</li>')[0] ?? '';
        expect(row.split('</summary>')[0]).not.toContain(id);
        expect(row).toContain(account);
        expect(row).toContain(grant.name);
        expect(row).not.toMatch(/<button|<form/);
      }
    }
    const other = local({ ...input, environment: 'other' });
    expect(other).not.toContain('Allow the worker to read');
    expect(other).toContain(id);
    const changed = local({ ...input, actions: input.actions.map(a => ({ ...a, verified: false })) });
    expect(changed).not.toContain('Allow the worker to read 4 secrets');
    expect(changed).toContain('Not confirmed with the provider');
  });

  it('distinguishes a bucket permission from a new bucket and keeps an unidentified recipient visible', () => {
    const address = 'google_storage_bucket_iam_member.storage_documents_service_worker';
    const input = makePlanReport({ project: 'Example', environment: 'production', planId: 'saved-id', scope: 'infrastructure-engine',
      actions: [
        { id: 'storage:documents', type: 'create', resource: { kind: 'storage', name: 'documents', provider: 'gcp' },
          reason: 'OpenTofu will create ' + address + '.', verified: true, billable: true, requiresConfirm: true, diff: [
            { field: address + '.member', from: 'resource absent', to: 'unknown' },
            { field: address + '.role', from: 'resource absent', to: 'permission to read and write objects' },
          ] },
        { id: 'service:worker', type: 'update', resource: { kind: 'service', provider: 'gcp', name: 'worker' }, verified: true,
          diff: [{ field: 'google_cloud_run_v2_worker_pool.template.0.service_account' }] },
      ] });
    const summary = local(input).split('<form ')[0];
    expect(summary).toContain('Give the worker access to files in “documents”');
    expect(summary).toContain('delete files');
    expect(summary).toContain('The review does not identify the Google account.');
    expect(summary).toContain('Storage and requests may incur charges');
    expect(summary).toContain('Change the Google account the worker runs as.');
    expect(local({ ...input, actions: input.actions.slice(0, 1) })).toContain('Grant access to files in “documents”');
    expect(summary).not.toContain('resource absent');
    expect(local(input)).toContain(address);
  });

  // Earlier plans saved the access review and native operations as a single string.
  const monitoring = report([action('gcp-monitoring:setup-123', 'production', {
    kind: 'environment', type: 'update', billable: true, requiresConfirm: true,
    reason: 'Set up the Cloud Monitoring dashboard and one alert policy per service, database, cache, queue and bucket. No GitHub repository is used. '
      + 'Google Cloud will email alerts@example.org when metric incidents open and close in production. HTTP alerts require at least three server errors in five minutes per service. '
      + 'Monitor out-of-memory events with a separate log alert for each worker pool (worker). Repeat events can send another email every five minutes, up to 20 notifications per day per pool. No closing email is sent for log alerts. '
      + 'Grant hypervibe-deploy@hv-example-prod.iam.gserviceaccount.com roles/monitoring.viewer, read-only, so hv_status can read the state of these alert policies. '
      + 'Monitor database postgres (db-123) in Google project hv-example-prod. Monitor storage documents (docs-123) in Google project hv-example-prod. '
      + 'create worker — worker ran out of memory alert. create web — HTTP 5xx response alert. create storage documents — server errors alert. create database postgres — high CPU utilization alert. create worker — failed health probe alert. '
      + 'create example / production Cloud Monitoring dashboard. create example / production incident email. create serviceAccount:hypervibe-deploy@hv-example-prod.iam.gserviceaccount.com roles/monitoring.viewer. create Enable monitoring.googleapis.com. '
      + 'Apply the saved Google project setup with administrator access. Operating native alert policies may incur charges.',
  })], { scope: 'infrastructure', environment: 'production', cloudTarget: { provider: 'gcp', projectId: 'hv-example-prod' } });

  it('separates the saved monitoring changes from costs, permissions and email limits before consent', () => {
    for (const html of [local(monitoring), renderPlanReportHtml(monitoring)]) {
      const preview = html.split('<div class="task-panel">').pop()?.split(/<form |<section |<details class="plan-details"/)[0] ?? '';
      expect(preview).toContain('Update Google Cloud monitoring');
      expect(preview).toContain('existing administrator access');
      expect(preview).toContain('read-only');
      expect(preview).toContain('alerts@example.org');
      expect(preview).toContain('three server errors in five minutes');
      expect(preview).toContain('20 notifications per day per pool');
      expect(preview).toContain('No closing email');
      expect(count(preview, 'hypervibe-deploy@hv-example-prod.iam.gserviceaccount.com')).toBe(1);
      expect(preview).not.toContain('hv_status');
      expect(html).not.toMatch(/\bhv_(?:status|plan|apply)\b|OpenTofu/i);
      expect(preview).not.toContain('Enable monitoring.googleapis.com');
      expect(preview).toContain('monitoring.googleapis.com');
      expect(count(preview, 'incur charges')).toBe(1);
      expect(preview).toMatch(/>web — HTTP 5xx response alert<\//);
      expect(count(preview, 'class="plan-operation"')).toBe(9);
      expect(html).toContain('hypervibe-deploy@hv-example-prod.iam.gserviceaccount.com');
      expect(html).toContain('roles/monitoring.viewer');
      expect(html).toContain('db-123');
      expect(html).not.toContain('alert. create web');
    }
    expect(local(monitoring)).toContain('Your approval covers the entire plan. Your agent can apply it immediately.');
  });

  it('names the monitoring reader even if the native grant already exists', () => {
    const input = report([action('gcp-monitoring:setup-789', 'production', {
      type: 'update', kind: 'environment', requiresConfirm: true,
      reason: 'Dashboard only. No incident emails will be sent. Grant deploy@example.org roles/monitoring.viewer, read-only, so hv_status can read the state of these alert policies.',
    })]);
    const preview = local(input).split('<form ')[0];
    expect(preview).toContain('deploy@example.org');
    expect(preview).toContain('No incident emails will be sent.');
    expect(preview).not.toContain('incur charges');
  });

  it('keeps destructive changes, unknown warnings and the original authorization on a saved mixed plan', () => {
    const input = report([action('gcp-monitoring:setup-456', 'production', {
      type: 'update', kind: 'environment', requiresConfirm: true, billable: true,
      reason: 'Disable the dedicated identity, pool and provider. Review <unknown> before proceeding. destroy old alert. replace v2.3 policy. update support@example.org.',
    }), action('bucket', 'receipts')]);
    const html = local(input);
    const preview = html.split('<form ')[0];
    expect(preview).toMatch(/Destroy<\/b><span>old alert[\s\S]*Replace<\/b><span>v2.3 policy[\s\S]*Update<\/b><span>support@example.org/);
    expect(preview).toContain('Review &lt;unknown&gt; before proceeding.');
    expect(preview).toContain('may incur charges');
    expect(html).toContain('name="digest" value="' + 'a'.repeat(64) + '"');
    expect(html).toContain('Approve all 2 actions');
  });

  it.each(['aws', 'azure'])('breaks up long %s effects without splitting addresses, prices or markup', provider => {
    const reason = 'Send notices to team@example.org for v1.2.3 on api.example.org. The current estimate is $12.50 per month. '
      + 'Check the existing deployment before switching traffic to the new service. Retain the old server until the change is verified. Keep <script> as text.';
    const input = report([action('service:web', 'web', { provider, kind: 'service', reason })]);
    for (const html of [local(input), renderPlanReportHtml(input)]) {
      expect(html).not.toContain(reason.slice(0, 170));
      expect(html).toContain('team@example.org for v1.2.3 on api.example.org.');
      expect(html).toContain('$12.50 per month.');
      expect(html).toContain('Keep &lt;script&gt; as text.');
    }
  });

  it('uses the secret collection wordmark and primary action palette on the approval and exported report', () => {
    const secret = pageShell({ tabTitle: 'Supply an email key', body: '', agent: 'your agent', storedWhere: 'Saved in staging' });
    const mark = secret.match(/<\w+ class="wordmark"[^>]*>hyper<span>vibe<\/span><\/\w+>/)![0];
    for (const html of [local(engine), renderPlanReportHtml(engine)]) {
      expect(html).toContain(mark);
      expect(html).toMatch(/--signal-300:\s*#79d98b/);
    }
  });

  it('identifies the app, environment, site and cloud together on the approval and saved report', () => {
    const input = { ...engine, project: 'Field Notes', environment: 'preview', siteHostname: 'preview.example.com',
      cloudTarget: { provider: 'gcp' as const, projectId: 'field-notes-preview' } };
    for (const page of [local(input), renderPlanReportHtml(input)]) {
      const target = page.match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
      expect(target).toContain('<dt>Project</dt><dd>Field Notes</dd>');
      expect(target).toContain('<dt>Environment</dt><dd>preview</dd>');
      expect(target).toContain('<dt>Website</dt>');
      expect(target).toContain('<dt>Cloud</dt>');
      expect(target).toContain('Google Cloud');
      expect(target).toContain('href="https://preview.example.com" target="_blank" rel="noopener noreferrer"');
      expect(target).not.toContain(input.cloudTarget.projectId);
    }
    expect(local({ ...input, siteHostname: 'bad.example/avatar?token=value' })).not.toContain('href="https://bad.example');
    expect(local({ ...input, siteHostname: undefined })).not.toContain('href="https://preview.example.com');
  });

  it('keeps the action, its target and approval together, with reference material in its own panel', () => {
    const html = local(engine);
    const panel = html.split('<div class="task-panel">')[1]?.split('<div class="support-panel">')[0] ?? '';
    expect(panel).toMatch(/<h1>[^<]+<\/h1>[\s\S]*?<dl class="context plan-target"[\s\S]*?id="approval"/);
    expect(panel).not.toContain('class="plan-details"');
    expect(html.split('<div class="support-panel">')[1]).toContain('Resource map and plan details');
  });

  it('names the reviewed cloud when an app-wide resource is filed under another host', () => {
    const shared = { ...engine, hostingProvider: 'aws' as const, cloudTarget: { provider: 'gcp' as const, projectId: 'shared' } };
    for (const render of [local, renderPlanReportHtml]) {
      expect(render(shared)).toMatch(/<span class="target-cloud">[\s\S]*?<\/svg>Google Cloud<\/span>/);
    }
  });

  it('shows a different, self-contained cloud logo beside each accessible provider name', () => {
    for (const render of [local, renderPlanReportHtml]) {
      const logos = (['aws', 'azure', 'cloudrun'] as const).map((hostingProvider, index) => {
        const page = render({ ...engine, hostingProvider, cloudTarget: undefined });
        const badge = page.match(/<span class="target-cloud">([\s\S]*?)<\/svg>([\s\S]*?)<\/span>/);
        expect(badge?.[1]).toContain('aria-hidden="true"');
        expect(badge?.[2]).toContain(['AWS', 'Azure', 'Google Cloud'][index]);
        return badge![1];
      });
      expect(new Set(logos).size).toBe(3);
    }
  });

  it('shows each change’s own cloud logo and accessible name even in mixed plans', () => {
    const changes = ['gcp', 'google', 'cloudrun', 'azure', 'azure', 'aws', 'cloudflare'];
    const input = { ...engine, actions: changes.map((provider, i) => action('step-' + i, 'step ' + i, { provider })) };
    for (const html of [local(input), renderPlanReportHtml(input)]) {
      const rows = html.split('class="action-row"').slice(1).map(row => row.split('</summary>')[0]);
      expect(rows).toHaveLength(changes.length);
      for (const [index, name] of ['Google Cloud', 'Google Cloud', 'Cloud Run', 'Azure', 'Azure', 'AWS'].entries()) {
        const cloud = ['gcp', 'gcp', 'gcp', 'azure', 'azure', 'aws'][index];
        expect(rows[index]).toContain(name);
        expect(rows[index]).toContain('aria-hidden="true"');
        expect(rows[index]).toContain('href="#cloud-' + cloud + '"');
        expect(count(html, 'id="cloud-' + cloud + '"')).toBe(1);
      }
      expect(rows[6]).toContain('Cloudflare');
      expect(rows[6]).not.toContain('<svg');
    }
  });

  it('names the plan and when it was saved in the heading only, and keeps the cloud project as one small link', () => {
    for (const input of [engine, setup]) {
      const html = local(input);
      // The heading has the plan's name and when it was saved; the old block said both again, each on a row of its own.
      expect(html).not.toContain('<dt>Scope</dt>');
      expect(html).not.toContain('<dt>Created</dt>');
      expect(html).not.toContain('<dt>Google Cloud project</dt>');
      expect(html).not.toContain('<dl class="meta">');
      expect(count(html, '<time ')).toBe(1);
      expect(html).toContain('<dt>Saved</dt>');
      expect(html).toContain('<p class="where"><span>Google Cloud project <a href="https://console.cloud.google.com/welcome?project=hv-billforge-prod-012d0f4e" target="_blank" rel="noopener noreferrer"');
      // What is being approved is all still there.
      expect(html).toContain(input.approval === 'whole-plan' ? '>Approve plan</button>' : '>Approve all 2 actions</button>');
      expect(count(html, 'class="action-row"')).toBe(2);
    }
    expect(local(engine)).toContain('The database is created with deletion protection on.');
    expect(local(setup)).toContain('Billing account reports <a href="https://console.cloud.google.com/billing/ABCDEF-123456-ABCDEF/reports"');
  });

  it('keeps the plan\'s kind and creation time in that same small line on a saved report file, which has no such heading', () => {
    const html = renderPlanReportHtml(engine);
    expect(html).toMatch(/<p class="where"><span>Deployment plan<\/span><span>Google Cloud project <a [^>]*>hv-billforge-prod-012d0f4e<\/a><\/span><span>Created <time /);
    expect(html).not.toContain('Infrastructure engine');
    expect(html).not.toContain('<dt>Scope</dt>');
    expect(count(html, '<time ')).toBe(1);
  });

  // HYPERVIBE_WRITE_REVIEW_SAMPLES=<directory> writes the pages above to files, to look at in a browser.
  it.runIf(Boolean(process.env.HYPERVIBE_WRITE_REVIEW_SAMPLES))('writes sample pages', () => {
    const directory = process.env.HYPERVIBE_WRITE_REVIEW_SAMPLES!;
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'review-google-cloud-infrastructure-plan.html'), local(engine));
    writeFileSync(path.join(directory, 'review-google-cloud-setup-plan.html'), local(setup));
    writeFileSync(path.join(directory, 'review-monitoring.html'), local(monitoring));
    writeFileSync(path.join(directory, 'report-monitoring.html'), renderPlanReportHtml(monitoring));
    writeFileSync(path.join(directory, 'report-file-google-cloud-infrastructure-plan.html'), renderPlanReportHtml(engine));
  });
});
