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
    for (const recipient of ['shared-runtime', account]) {
      const titles = html.match(/<span class="action-name">[^<]+/g) ?? [];
      expect(titles.some(title => title.includes(recipient) && title.includes(key))).toBe(true);
    }
  });
  it('distinguishes the stored secret and its read permission, including previously saved plans', () => {
    const key = 'hv-example-api-key';
    const stored = action('secret-container:' + key, key, { kind: 'secret', type: 'noop' });
    const grant = action('secret-runtime-access:' + key, key, { kind: 'secret', requiresConfirm: true });
    const html = renderPlanReportHtml(report([stored, grant, ...filler]));
    expect(rowsOf(html, 'create')).toBe(0);
    expect(rowsOf(html, 'grant')).toBe(1);
    expect(html).toContain('<option value="grant">');
    expect(html).toContain('href="#group-0"');
    expect(html).not.toContain('data-action="' + stored.id + '"');
    expect(html).toContain('data-action="' + grant.id + '"');

    const mixed = renderPlanReportHtml(report([{ ...stored, type: 'create' }, { ...grant, type: 'destroy' }]));
    expect(rowsOf(mixed, 'create')).toBe(1);
    expect(rowsOf(mixed, 'revoke')).toBe(1);
    expect(mixed).toContain('data-action="' + grant.id + '" data-type="revoke"');
  });

  it.each(['azure', 'aws'])('distinguishes the bundled %s app identity from a service named runtime', provider => {
    const appIdentity = action('identity:runtime', 'runtime', { kind: 'service', provider });
    const service = action('service:runtime', 'runtime', { kind: 'service', provider });
    const html = renderPlanReportHtml(report([appIdentity, service, ...filler]));
    expect(buildReportMap([appIdentity, service]).groups.map(group => group.icon)).toEqual(['identity', 'service']);
    expect(html).toContain('<span class="node-title">runtime</span>');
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
    expect(map.groups.map(group => [group.icon, group.actions.map(a => a.id)])).toEqual([
      ['api', [api1.id, api2.id]], ['key', [grant.id]], ['storage', [bucket.id]],
    ]);
    expect(map.edges).toEqual([{ from: 0, to: 1 }]);
    const html = renderPlanReportHtml(report(actions));
    expect(html).toContain('run.googleapis.com');
    expect(html).toContain('cloudbuild.googleapis.com');
    expect(html).toContain('serviceAccount:build roles/run.admin');
    expect(html).not.toContain('unresolved-id');
    // A prerequisite is named like its own row; one the plan does not list is left out.
    expect(html).toMatch(/<a href="#action-0">[^<]+<\/a>/);
    expect(html.match(/class="action-row"/g)).toHaveLength(4);
  });

  it('shows costs, data risks, blockers and warnings without asking for approval in a row', () => {
    const html = renderPlanReportHtml(report([action('db', 'Catalog', {
      type: 'replace', requiresConfirm: true, billable: true, dataBearing: true, verified: false, fields: ['size'],
    })], { blocked: ['Choose target'], warnings: ['Check backup'] }));
    expect(html).not.toContain('<form');
    expect(html).toContain('data-requires-confirmation="true"');
    expect(html).toContain('data-badge="data"');
    expect(html).toContain('Choose target');
    expect(html).toContain('Check backup');
    expect(rowsOf(html, 'replace')).toBe(1);
    expect(rowsOf(html, 'create')).toBe(0);
  });

  it('counts proposed actions and explicitly names deletions and replacements', () => {
    const sentence = (actions: PlanReportAction[]) => /<p class="headline"><span>([^<]*)<\/span>/.exec(renderPlanReportHtml(report(actions)))?.[1];
    // A short plan lists every change, so a bare count of them is left out.
    expect(sentence([action('a', 'A'), action('b', 'B'), action('c', 'C', { type: 'update' })])).toBeUndefined();
    // Unconfirmed changes are never told together, so thirteen of them is more than the page lists.
    const dozen = Array.from({ length: 12 }, (_, index) => action('a' + index, 'A' + index, { verified: false }));
    const summaries = (['create', 'destroy', 'replace'] as const).map(type => sentence([...dozen, action('z', 'Z', { type })]));
    for (const summary of summaries) expect(summary).toContain('13');
    expect(new Set(summaries).size).toBe(3);
    expect(sentence([action('a', 'A'), action('d', 'D', { type: 'destroy' })])).toBeUndefined();
    expect(sentence([action('n', 'N', { type: 'noop' })])).not.toBe(sentence([]));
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
    expect(html).not.toContain('href="#action-2"');
    // With nothing unchanged left on the page, the filter does not offer it.
    expect(renderPlanReportHtml(report([action('web', 'web'), action('kept', 'kept', { type: 'noop' })]))).not.toContain('<option value="noop">');
  });

  it('shows no ids, engine addresses or raw timestamps, and still names its plan for the saved-review catalog', () => {
    const planId = '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10';
    const html = renderPlanReportHtml(report([action('service:web', 'web', { addresses: ['google_cloud_run_v2_service.web'], fields: ['template.containers'] })],
      { planId, createdAt: '2026-11-23T22:42:10.123Z' }));
    // The time is written for the reader's own clock, with a short readable fallback.
    expect(html).toMatch(/<time datetime="2026-11-23T22:42:10\.123Z" data-local>[^<]+<\/time>/);
    // What a reader sees: the page without its head and without tag attributes.
    const visible = html.slice(html.indexOf('<body')).replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]*>/g, ' ');
    for (const technical of [planId, 'service:web', 'google_cloud_run_v2_service.web', 'template.containers', '2026-11-23T22:42']) {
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
    expect(html).not.toContain('data-badge="confirm"');
    expect(html).toMatch(/data-badge="cost" title="[^"]+" aria-label="[^"]+">2\b/);
    expect(html).toMatch(/data-badge="data" title="[^"]+" aria-label="[^"]+">1\b/);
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
    expect(html).toContain('<details class="notice info">');
    expect(html).toContain('&quot;web&quot;');
    expect(html).toContain('class="notice warning"');
    // Without the note the same lines are ordinary warnings: an existing environment that cannot be read is a real problem.
    expect(renderPlanReportHtml(report([], { scope: 'full', warnings: expected }))).toContain('class="notice warning"');
  });

  it('keeps real risks visible and leaves traffic changes in the scope of their plan', () => {
    const destructive = 'This environment declares no services; any previously created services will be deleted.';
    const html = renderPlanReportHtml(report([action('domain:example.com', 'example.com', { kind: 'domain' })], {
      scope: 'infrastructure-engine', warnings: [gcpInfrastructureNotes.release, destructive, 'A new provider warning.'],
    }));
    expect(html).toContain('class="notice warning"');
    expect(html).toContain('A new provider warning.</li>');
    expect(html).toContain('class="notice info"');
    const trafficPlan = report([action('domain:example.com', 'example.com', { kind: 'domain' })], {
      scope: 'infrastructure-engine', warnings: [gcpInfrastructureNotes.release],
    });
    expect(renderPlanReportHtml(trafficPlan)).not.toContain('class="notice warning"');
  });

  it('explains both connection prerequisites and preserves an unfamiliar qualification', () => {
    const qualifiedCost = 'Database: shared CPU, 0.6 GB, about US$10 a month plus storage. New databases start with 7 daily backups and 7 days of point-in-time recovery; existing backup and recovery settings are preserved. Deletion protection is off. Backup verification failed.';
    const html = renderPlanReportHtml(report([action('service:web', 'web', { kind: 'service' })], {
      scope: 'infrastructure-engine', warnings: [gcpInfrastructureNotes.release, gcpInfrastructureNotes.database, gcpInfrastructureNotes.redis, qualifiedCost],
    }));
    expect(html).toContain('Redis');
    expect(html).toContain('<li>' + qualifiedCost + '</li>');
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
    expect(html.indexOf('data-action="' + map.groups[0].actions[0].id + '"')).toBeLessThan(html.indexOf('data-action="' + map.groups[1].actions[0].id + '"'));
  });

  it('retains the empty plan and its blockers without an interactive map', () => {
    const html = renderPlanReportHtml(report([], { blocked: ['Project access required'] }));
    expect(html).not.toContain('class="action-row"');
    expect(html).toContain('Project access required');
    expect(html).not.toContain('class="map-canvas"');
  });

  it('explains how approval works when reviewing a saved project setup', () => {
    const setup = report([action('create-project', 'Google Cloud project')], { approval: 'whole-plan' });
    expect(renderPlanReportHtml(setup)).toContain('<dl class="meta">');
    expect(renderPlanReportHtml({ ...setup, approval: undefined })).not.toContain('<dl class="meta">');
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

  it('shows the public DNS zone, payer project and cost before consent without expanding details', () => {
    const address = 'google_dns_managed_zone.hv-1234';
    const input = report([action('project-setup:' + address, 'example.org', {
      addresses: [address], billable: true, requiresConfirm: true,
    })], { target: 'shop-live', approval: 'whole-plan' });
    const html = local(input);
    const before = html.slice(html.indexOf('<h1>'), html.indexOf('<form hidden id="approval"'));
    for (const fact of ['example.org', 'shop-live', 'US$0.20']) expect(before).toContain(fact);
    expect(before).not.toContain('<details');
  });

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
    expect(page).toMatch(/<button type="submit"[^>]*>[^<]*6\b/);
    expect(count(page, 'class="review-back"')).toBe(1);
    expect(page.indexOf('class="review-back"')).toBeGreaterThan(page.indexOf('class="plan-details"'));
    expect(page).toContain('name="digest" value="' + 'a'.repeat(64) + '"');
    expect(page).toContain('name="csrf" value="csrf-token"');
    for (const html of [page, renderPlanReportHtml(input)]) {
      const overview = html.split('class="plan-overview"')[1]?.split('</ul>')[0];
      expect(overview).toContain('class="secret-links"');
      expect(overview).toContain('worker');
      expect(overview).not.toContain(id);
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
    expect(other).not.toContain('class="secret-links"');
    expect(other).toContain(id);
    const changed = local({ ...input, actions: input.actions.map(a => ({ ...a, verified: false })) });
    expect(changed).not.toContain('class="secret-links"');
    expect(changed).not.toContain('class="detail access-detail"');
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
    expect(summary).toMatch(/href="#action-0">[^<]*worker[^<]*documents/);
    expect(summary).toContain('href="#action-1"');
    const alone = local({ ...input, actions: input.actions.slice(0, 1) }).split('<form ')[0];
    expect(alone).toMatch(/<h1>[^<]*documents/);
    expect(alone).not.toMatch(/<h1>[^<]*worker/);
    expect(alone).toMatch(/class="single-effect">[^<]+</);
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
      expect(preview).toContain('class="plan-facts"');
      expect(preview).toContain('alerts@example.org');
      expect(preview).toContain('20');
      expect(count(preview, 'hypervibe-deploy@hv-example-prod.iam.gserviceaccount.com')).toBe(1);
      expect(preview).not.toContain('hv_status');
      expect(html).not.toMatch(/\bhv_(?:status|plan|apply)\b|OpenTofu/i);
      expect(preview).toContain('monitoring.googleapis.com');
      expect(preview).toContain('HTTP 5xx');
      expect(count(preview, 'class="plan-operation"')).toBe(9);
      expect(html).toContain('hypervibe-deploy@hv-example-prod.iam.gserviceaccount.com');
      expect(html).toContain('roles/monitoring.viewer');
      expect(html).toContain('db-123');
    }
    expect(local(monitoring)).toContain('aria-describedby="approval-note"');
  });

  it('names the monitoring reader even if the native grant already exists', () => {
    const input = report([action('gcp-monitoring:setup-789', 'production', {
      type: 'update', kind: 'environment', requiresConfirm: true,
      reason: 'Dashboard only. No incident emails will be sent. Grant deploy@example.org roles/monitoring.viewer, read-only, so hv_status can read the state of these alert policies.',
    })]);
    const preview = local(input).split('<form ')[0];
    expect(preview).toContain('deploy@example.org');
    expect(preview).not.toContain('data-badge="cost"');
  });

  it('keeps destructive changes, unknown warnings and the original authorization on a saved mixed plan', () => {
    const input = report([action('gcp-monitoring:setup-456', 'production', {
      type: 'update', kind: 'environment', requiresConfirm: true, billable: true,
      reason: 'Disable the dedicated identity, pool and provider. Review <unknown> before proceeding. destroy old alert. replace v2.3 policy. update support@example.org.',
    }), action('bucket', 'receipts')]);
    const html = local(input);
    const preview = html.split('<form ')[0];
    expect(preview).toMatch(/data-type="destroy"[^>]*>[\s\S]*?old alert[\s\S]*?data-type="replace"[^>]*>[\s\S]*?v2.3 policy[\s\S]*?data-type="update"[^>]*>[\s\S]*?support@example.org/);
    expect(preview).toContain('Review &lt;unknown&gt; before proceeding.');
    expect(preview).toContain('class="plan-facts"');
    expect(html).toContain('name="digest" value="' + 'a'.repeat(64) + '"');
    expect(html).toMatch(/<button type="submit"[^>]*>[^<]*2\b/);
  });

  it.each(['aws', 'azure'])('breaks up long %s effects without splitting addresses, prices or markup', provider => {
    const reason = 'Send notices to team@example.org for v1.2.3 on api.example.org. The current estimate is $12.50 per month. '
      + 'Check the existing deployment before switching traffic to the new service. Retain the old server until the change is verified. Keep <script> as text.';
    const input = report([action('service:web', 'web', { provider, kind: 'service', reason })]);
    for (const html of [local(input), renderPlanReportHtml(input)]) {
      expect(html).not.toContain(reason.slice(0, 170));
      for (const value of ['team@example.org', 'v1.2.3', 'api.example.org', '$12.50', '&lt;script&gt;']) expect(html).toContain(value);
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

  it('identifies the app, environment, site, cloud target and account user together on the approval and saved report', () => {
    const input = { ...engine, project: 'Field Notes', environment: 'preview', siteHostname: 'preview.example.com',
      cloudTarget: { provider: 'gcp' as const, projectId: 'field-notes-preview' },
      cloudAccount: { status: 'signed_in' as const, user: 'dave@example.com', reachesTarget: true, targetName: 'Field Notes Preview' } };
    for (const page of [local(input), renderPlanReportHtml(input)]) {
      const target = page.match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
      for (const value of ['Field Notes', 'preview']) expect(target).toContain('<dd>' + value + '</dd>');
      expect(target).toContain('href="#cloud-gcp"');
      expect(target).toContain('href="https://preview.example.com" target="_blank" rel="noopener noreferrer"');
      expect(target).toContain('<dt>Google project</dt><dd>Field Notes Preview (field-notes-preview)</dd>');
      expect(target).toContain('<dt>Signed in as</dt><dd>dave@example.com</dd>');
    }
    const awsTarget = local({
      ...engine, hostingProvider: 'aws',
      cloudTarget: { provider: 'aws', accountId: '123456789012', region: 'us-west-2' },
      cloudAccount: { status: 'signed_in', user: 'user/dave', reachesTarget: false },
    }).match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
    expect(awsTarget).toContain('<dt>AWS account</dt><dd>123456789012 · us-west-2</dd>');
    expect(awsTarget).toContain('<dt>Signed in as</dt><dd>user/dave <span class="target-mismatch">· different AWS account (Hypervibe’s deployment access applies the change)</span></dd>');

    const azureTarget = local({
      ...engine, hostingProvider: 'azure',
      cloudTarget: { provider: 'azure', subscriptionId: '11111111-2222-3333-4444-555555555555', resourceGroup: 'rg-prod' },
      cloudAccount: { status: 'not_signed_in', account: 'dave@acme.onmicrosoft.com' },
    }).match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
    expect(azureTarget).toContain('<dt>Azure subscription</dt><dd>11111111-2222-3333-4444-555555555555 · rg-prod</dd>');
    expect(azureTarget).toContain('<dt>Project account</dt><dd>dave@acme.onmicrosoft.com <span class="muted">(signed out · Hypervibe’s deployment access still applies changes)</span></dd>');

    const setupSignedOut = local({
      ...setup,
      approval: 'whole-plan' as const,
      cloudAccount: { status: 'not_signed_in', account: 'dave@acme.org' },
    }).match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
    expect(setupSignedOut).toContain('<dt>Project account</dt><dd>dave@acme.org <span class="muted">(signed out · sign in before applying)</span></dd>');

    const signedOutTarget = local({
      ...engine,
      cloudAccount: { status: 'not_signed_in' },
    }).match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
    expect(signedOutTarget).toContain('<dt>Signed in as</dt><dd><span class="muted">Not signed in on this machine</span></dd>');

    const escapedTarget = local({
      ...engine,
      cloudAccount: { status: 'signed_in', user: '<script>x()</script>', targetName: '<b>Prod</b>' },
    }).match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
    expect(escapedTarget).not.toContain('<script>');
    expect(escapedTarget).toContain('&lt;script&gt;x()&lt;/script&gt;');
    expect(escapedTarget).toContain('&lt;b&gt;Prod&lt;/b&gt; (hv-billforge-prod-012d0f4e)');

    expect(local({ ...input, siteHostname: 'bad.example/avatar?token=value' })).not.toContain('href="https://bad.example');
    expect(local({ ...input, siteHostname: undefined })).not.toContain('href="https://preview.example.com');
  });

  it('keeps the action, its target and approval together, with reference material in its own panel', () => {
    const html = local(engine);
    const panel = html.split('<div class="task-panel">')[1]?.split('<div class="support-panel">')[0] ?? '';
    expect(panel).toMatch(/<h1>[^<]+<\/h1>[\s\S]*?<dl class="context plan-target"[\s\S]*?id="approval"/);
    expect(panel).not.toContain('class="plan-details"');
    expect(html.split('<div class="support-panel">')[1]).toContain('class="plan-details"');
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
      expect(html).not.toContain('<dl class="meta">');
      expect(count(html, '<time ')).toBe(1);
      expect(html).toMatch(/class="review-meta".*?<time /);
      expect(html).toContain('<a href="https://console.cloud.google.com/welcome?project=hv-billforge-prod-012d0f4e" target="_blank" rel="noopener noreferrer"');
      // What is being approved is all still there.
      expect(count(html, '<button type="submit"')).toBe(1);
      expect(count(html, 'class="action-row"')).toBe(2);
    }
    expect(local(engine)).toContain(engine.warnings[0]);
    expect(local(setup)).toContain('<a href="https://console.cloud.google.com/billing/ABCDEF-123456-ABCDEF/reports"');
  });

  it('keeps the plan\'s kind and creation time in that same small line on a saved report file, which has no such heading', () => {
    const html = renderPlanReportHtml(engine);
    expect(html).toMatch(/<p class="where"><span>[^<]+<\/span><span>[^<]*<a [^>]*>hv-billforge-prod-012d0f4e<\/a><\/span><span>[^<]*<time /);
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
