import { describe, expect, it } from 'vitest';
import { makePlanReport, type PlanReport } from '../../domain/plan/plan-report.js';
import { renderPlanReportHtml } from '../plan-report-html.js';
import { reviewDetail } from '../local-review.js';

const step = (type: string, kind: string, name: string, extra: Record<string, unknown> = {}) => ({
  id: kind + ':' + name, type, verified: true, resource: { kind, name, provider: 'railway' }, ...extra,
});
const report = (actions: unknown[], extra: { scope?: string; blocked?: string[]; warnings?: string[] } = {}) =>
  makePlanReport({ planId: 'plan-id', project: 'Post Office', environment: 'staging', scope: 'full', actions, ...extra });
function decision(input: PlanReport) {
  return reviewDetail({ id: input.planId, kind: 'plan', title: 'Infrastructure plan', project: input.project, report: input,
    details: [], aliases: [], status: 'Awaiting approval', approval: { digest: 'example' } }, '/v/local/', '/v/local/r/plan-id', [], 'test-csrf');
}
const text = (html: string) => html.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const beforeApproval = (html: string) => text(html.slice(0, html.indexOf('id="approval"')));
const row = (html: string, id: string) => text(html.split('data-action="' + id + '"')[1]!.split('<summary>')[1]!.split('</summary>')[0]!);

describe('explaining plan actions to an app builder', () => {
  it('shows one first-step service as a plain change, then the approve button, with no counts or provider IDs', () => {
    const reason = "Create only this environment's empty web instance under accepted service bd3d9221-aefa-4668-871c-e3fd029a6a01; preserve other environments";
    const warning = 'Using API_KEY from the shared .env. Check it is right for "staging".';
    const later = 'First step only: this plan only sets up the service "web". A second plan then covers the bucket "media", for you to approve separately.';
    const local = decision(report([step('noop', 'database', 'existing', { dataBearing: true }), step('create', 'service', 'web', { reason, billable: true, requiresConfirm: true })], { scope: 'hosting-bindings', warnings: [warning, later] }));
    const explanation = beforeApproval(local);
    expect(local).toContain('<h1>Create the “web” app service</h1>');
    expect(explanation).toContain('Starts empty, in this environment only. This can incur charges.');
    // The one listed action already says all of this.
    expect(explanation).not.toMatch(/1 proposed action|flagged for confirmation|1 may incur charges|holds data/);
    // The provider's own ID stays with the action's details, not in the sentence the reader decides on.
    expect(explanation).not.toContain('bd3d9221');
    expect(text(local.slice(local.indexOf('id="review"')))).toContain('bd3d9221-aefa-4668-871c-e3fd029a6a01');
    expect(explanation).toContain(warning.replace(/"/g, '&quot;'));
    expect(local).toContain('<h3>Warnings</h3>');
    expect(explanation).not.toContain('A second plan then covers');
    expect(local.slice(local.indexOf('id="approval"'))).toContain('A second plan then covers the bucket &quot;media&quot;');
    expect(text(local)).toContain('return to your agent');
  });
  it('keeps a data warning for one proposed action on both the approval and export', () => {
    const input = report([step('update', 'database', 'archive', { dataBearing: true, billable: true, requiresConfirm: true })]);
    for (const html of [beforeApproval(decision(input)), text(renderPlanReportHtml(input)).split('Resource map')[0]!]) {
      expect(html).toContain('1 holds data');
      expect(html).toMatch(/incur charges/);
      expect(html).not.toMatch(/1 proposed action|1 flagged for confirmation|1 may incur charges/);
    }
  });
  it('leaves the map and the filters off a plan short enough to read at a glance', () => {
    const steps = ['web', 'worker', 'jobs', 'cron'].map(name => step('create', 'service', name));
    const short = decision(report(steps.slice(0, 1)));
    for (const marker of ['id="resource-map"', 'id="search"', 'id="action-type"', 'class="result-count"']) expect(short).not.toContain(marker);
    // The one action is already open under the link that points at it.
    expect(short).toMatch(/id="action-0"[^>]*>\s*(?:<span[^>]*><\/span>)?\s*<details open>/);
    expect(decision(report(steps.slice(0, 3)))).not.toContain('id="resource-map"');
    const long = decision(report(steps));
    for (const marker of ['id="resource-map"', 'id="search"', 'id="action-type"']) expect(long).toContain(marker);
    expect(long).not.toContain('<details open>');
    expect(renderPlanReportHtml(report(steps.slice(0, 1)))).not.toContain('id="resource-map"');
  });
  it('lists every change of a plan beside the approve button instead of counting them', () => {
    const names = ['web', 'worker', 'jobs', 'cron', 'mail', 'search'];
    const steps = [...names.map(name => step('create', 'service', name, { billable: name === 'web', requiresConfirm: true })),
      step('destroy', 'cache', 'old', { dataBearing: true, requiresConfirm: true })];
    const explanation = beforeApproval(decision(report(steps)));
    for (const name of [...names, 'old']) expect(explanation).toContain('“' + name + '”');
    // The removal leads, with what it risks. The charge sits on its own line, said once and briefly.
    expect(explanation.indexOf('“old”')).toBeLessThan(explanation.indexOf('“web”'));
    expect(explanation).toMatch(/erase/);
    expect(explanation).toContain('Create the “web” app service · Railway · may incur charges');
    expect(beforeApproval(decision(report([...steps, step('update', 'secret', 'API_KEY')])))).not.toContain('no further detail');
    expect(explanation).not.toMatch(/This can incur charges|proposed action|flagged for confirmation|\d+ may incur charges|Review all/);

    // Past a dozen, the page lists the first dozen and says how many changes there are and what they involve.
    const many = Array.from({ length: 14 }, (_, index) => step('create', 'service', 'app' + index, { billable: true }));
    const long = beforeApproval(decision(report(many)));
    expect(long).toContain('14 proposed actions.');
    expect(long).toContain('14 may incur charges');
    expect(long).toContain('See all 14 changes');
    expect(long).toContain('“app11”');
    expect(long).not.toContain('“app12”');
  });
  it('ends a recorded reason with a full stop before the next sentence', () => {
    const local = decision(report([step('create', 'service', 'web', { reason: 'Create the service for this app', billable: true })]));
    expect(beforeApproval(local)).toContain('Create the service for this app. This can incur charges.');
  });
  it('shows the one decision before approval and puts the underlying setup behind a disclosure', () => {
    const unchanged = Array.from({ length: 48 }, (_, n) => step('noop', 'service', 'service-' + n));
    const plan = makePlanReport({ planId: 'setup-example', project: 'field-notes', scope: 'Google Cloud project setup',
      setupPurpose: 'google-project-rename', approval: 'whole-plan', cloudTarget: {provider: 'gcp', projectId: 'field-notes-app'},
      billingAccount: 'ABCDEF-123456-ABCDEF', actions: [...unchanged, step('update', 'project', 'unused', {
        id: 'project-setup:google_project.hypervibe', resource: {kind: 'project', provider: 'gcp', name: 'Rename Google project 123456 from “Hypervibe” to “Field Notes”'},
        reason: 'OpenTofu will update google_project.hypervibe.', diff: [{ field: 'name' }],
      })] });
    const html = decision(plan);
    expect(html).toContain('<h1>Rename “Hypervibe” to “Field Notes”</h1>');
    const firstScreen = html.split('<details class="plan-details"')[0]!;
    expect(beforeApproval(firstScreen)).toContain('field-notes-app');
    expect(firstScreen).toContain('>Approve rename</button>');
    expect(firstScreen).not.toMatch(/48 other|1 proposed action|changed settings individually|Billing account|View action details|Resource map/);
    expect(html).toContain('<summary>Plan details</summary>');
    expect(html).toContain('ABCDEF-123456-ABCDEF');
  });

  it('names the empty migration secret beside approval and in the exported setup plan', () => {
    const suffix = '0123456789abcdef0123';
    const name = 'Empty migration secret container · hv-transfer-' + suffix;
    const address = 'google_secret_manager_secret.transfer_' + suffix;
    const input = makePlanReport({ planId: 'setup-example', project: 'example', scope: 'Google Cloud project setup',
      setupPurpose: 'railway-transfer', approval: 'whole-plan',
      actions: [step('create', 'secret', name, { id: 'transfer-slot:secret:' + suffix,
        resource: { kind: 'secret', name, provider: 'gcp' }, metadata: { engineSegment: { addresses: [address] } } })] });
    const local = decision(input);
    expect(beforeApproval(local)).toContain(name);
    expect(renderPlanReportHtml(input)).toContain('<span class="action-name">' + name + '</span>');
  });

  it('names the resource, setting and data at risk before approval and in the closed action rows', () => {
    const input = report([
      step('create', 'queue', 'receipts'),
      step('update', 'service', 'checkout', { diff: [{ field: 'workloadKind', from: 'web', to: 'worker' }] }),
      step('destroy', 'database', 'archive', { dataBearing: true, billable: true }),
    ]);
    const local = decision(input), exported = renderPlanReportHtml(input);
    for (const html of [local, exported]) {
      expect(row(html, 'queue:receipts')).toMatch(/(create|add|set up).*receipts.*queue|queue.*receipts/i);
      expect(row(html, 'service:checkout')).toMatch(/web.*worker/i);
      expect(row(html, 'database:archive')).toMatch(/(erase|lost|lose).*data|data.*(lost|loss)/i);
    }
    const explanation = beforeApproval(local);
    for (const name of ['receipts', 'checkout', 'archive']) expect(explanation).toContain(name);
    expect(explanation).toMatch(/web.*worker/i);
    expect(explanation).toMatch(/(erase|lost|lose).*data|data.*(lost|loss)/i);
    expect(explanation).toMatch(/charg|cost/i);
    expect(explanation).not.toMatch(/take a number|take a nap|changes \d+ things?/i);
    expect(explanation).toMatch(/background jobs.*worker/i);
    expect(local).toContain('>Approve all 3 actions</button>');
    expect(local).toContain('<summary>Plan details</summary>');
  });

  it('gives ordinary work a little personality and keeps an uncertain or blocked plan literal', () => {
    const queued = step('create', 'queue', 'receipts');
    expect(text(renderPlanReportHtml(report([queued])))).toContain('take a number');
    const already = step('noop', 'service', 'checkout');
    expect(text(renderPlanReportHtml(report([already])))).toContain('The to-do list can take a nap.');
    for (const input of [report([already], { blocked: ['Connect the account'] }), report([{ ...already, verified: false }]),
      report([queued], { warnings: ['Check access first'] }), report([{ ...queued, billable: true }])]) {
      expect(text(renderPlanReportHtml(input))).not.toMatch(/take a number|take a nap|Everything already matches/i);
    }
  });

  it('distinguishes removing read permission, removing a queue connection and deleting data', () => {
    const input = report([step('destroy', 'secret', 'API_KEY', { id: 'secret-runtime-access:API_KEY' }),
      step('destroy', 'queue', 'emails', { id: 'queue:emails:destroy', verified: false,
        reason: 'Queue "emails" was removed from the spec; clearing the binding (postgres tables are app-managed and untouched)' })]);
    const html = renderPlanReportHtml(input);
    expect(row(html, 'secret-runtime-access:API_KEY')).toMatch(/read.*permission|permission.*read/i);
    expect(row(html, 'queue:emails:destroy')).toMatch(/disconnect|connection/i);
    expect(beforeApproval(decision(input))).not.toMatch(/delete the.*secret|delete the.*queue|erase.*data/i);
  });

  it('keeps an existing deployment problem visible beside the setting that would change', () => {
    const changed = step('update', 'service', 'web', { reason: 'The latest deployment failed.',
      diff: [{ field: 'public', from: 'false', to: 'true' }] });
    const summary = beforeApproval(decision(report([changed])));
    expect(summary).toMatch(/private.*public/);
    expect(summary).toContain('The latest deployment failed.');
  });

  it('keeps later destructive actions visible when a long plan has more steps than fit beside approval', () => {
    const creates = ['web', 'worker', 'jobs', 'metrics', 'images'].map(name => step('create', 'service', name));
    const html = decision(report([...creates, step('replace', 'volume', 'uploads', { dataBearing: true })]));
    expect(beforeApproval(html)).toMatch(/uploads/);
    // Six changes fit beside approval, so each is named there and none is left to a count.
    for (const name of ['web', 'worker', 'jobs', 'metrics', 'images']) expect(beforeApproval(html)).toContain('“' + name + '”');
    expect(beforeApproval(html)).toMatch(/uploads.*(erase|data)/i);
  });

  it('previews long lists of settings and links to the complete explanation', () => {
    const settings = ['A', 'B', 'C', 'D', 'E'].map(name => ({ field: 'env:' + name }));
    const html = decision(report([step('update', 'service', 'web', { diff: settings })]));
    const preview = beforeApproval(html);
    expect(preview).toContain('2 more setting changes');
    expect(preview).not.toContain('the E environment variable');
    expect(html.split('<summary>Plan details</summary>')[1]).toContain('the E environment variable');
  });

  it.each([['create', 'create', /add/i], ['destroy', 'delete', /remove/i], ['replace', 'replace', /replace/i]] as const)(
    'preserves the proposed %s operation for a cloud component it cannot name', (type, operation, verb) => {
      const address = 'google_storage_bucket.storage_uploads';
      const input = report([step(type, 'storage', 'uploads', {
        reason: 'OpenTofu will ' + operation + ' ' + address + '.',
        resource: {kind: 'storage', name: 'uploads', provider:'gcp'}, metadata: {engineSegment: {addresses:[address]}},
      })]);
      expect(row(renderPlanReportHtml(input), 'storage:uploads')).toMatch(verb);
    });
});
