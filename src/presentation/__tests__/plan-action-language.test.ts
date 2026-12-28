import { describe, expect, it } from 'vitest';
import { makePlanReport, type PlanReport, type PlanReportAction } from '../../domain/plan/plan-report.js';
import { renderPlanNotices, renderPlanReportHtml } from '../plan-report-html.js';
import { describePlanAction } from '../plan-action-copy.js';
import { describeCloudChanges } from '../plan-cloud-changes.js';
import { reviewDetail } from '../local-review.js';

const step = (type: string, kind: string, name: string, extra: Record<string, unknown> & { reason?: string } = {}) => ({
  id: kind + ':' + name, type, verified: true, resource: { kind, name, provider: 'railway' }, ...extra,
});
const report = (actions: unknown[], extra: { scope?: string; blocked?: string[]; warnings?: string[] } = {}) =>
  makePlanReport({ planId: 'plan-id', project: 'Post Office', environment: 'staging', scope: 'full', actions, ...extra });
function decision(input: PlanReport) {
  return reviewDetail({ id: input.planId, kind: 'plan', title: 'Infrastructure plan', project: input.project, report: input,
    details: [], aliases: [], status: 'Awaiting approval', approval: { digest: 'example' } }, '/v/local/', '/v/local/r/plan-id', [], 'test-csrf');
}
const text = (html: string) => html.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const panel = (html: string) => html.split('<form ')[0];
const beforeApproval = (html: string) => text(panel(html));
const row = (html: string, id: string) => text(html.split('data-action="' + id + '"')[1]!.split('<summary>')[1]!.split('</summary>')[0]!);

describe('explaining plan actions to an app builder', () => {
  it('preserves recipient addresses and resource names that happen to contain an engine name', () => {
    const input = report([step('update', 'service', 'opentofu', {
      reason: 'OpenTofu will update google_cloud_run_v2_service.opentofu. Google Cloud will email opentofu@example.test.',
    })], { warnings: ['Access is moving to Team OpenTofu.'] });
    for (const html of [decision(input), renderPlanReportHtml(input)]) {
      expect(text(html)).toContain('opentofu@example.test');
      expect(text(html)).toContain('google_cloud_run_v2_service.opentofu');
      expect(text(html)).toContain('Team OpenTofu');
      expect(text(html)).not.toContain(input.actions[0].reason);
    }
  });

  it('keeps the agent’s monitoring follow-up off a saved browser approval and its export', () => {
    const warnings = [
      'Post Office (staging) — Would you like incident emails when problems start and end? HTTP alerts start at three server errors per service in five minutes. Google may charge for monitoring. Choose a team inbox that can appear in the repository, or keep current settings. Delivery starts only after approval.',
      'Runtime monitoring has no dedicated health signal for Google sign-in for web, release command, secrets.',
      'After the infrastructure settles, run hv_plan again and review the Google project monitoring changes for the applied resource identities. Apply its saved plan with hv_apply.',
    ];
    const input = report([step('create', 'service', 'Google sign-in for web', {
      id: 'iap-invoker:web', resource: { kind: 'service', provider: 'gcp', name: 'Google sign-in for web' },
      reason: 'OpenTofu will create google_cloud_run_v2_service_iam_member.web_iap.',
      diff: [
        { field: 'google_cloud_run_v2_service_iam_member.web_iap.member', from: 'resource absent', to: 'unknown' },
        { field: 'google_cloud_run_v2_service_iam_member.web_iap.role', from: 'resource absent', to: 'permission to invoke this service' },
      ],
      requiresConfirm: true,
    })], { scope: 'infrastructure-engine', warnings });
    for (const html of [decision(input), renderPlanReportHtml(input)]) {
      for (const message of warnings) expect(text(html)).not.toContain(message);
      expect(text(html)).not.toMatch(/hv_plan|hv_apply|OpenTofu/);
      expect(html).toContain('data-action="iap-invoker:web"');
      expect(html).toContain('class="action-effect"');
    }
    expect(renderPlanNotices(input).decision).toBe('');
    expect(renderPlanNotices(input).followUp).toContain('secrets');
    expect(input.warnings).toEqual(warnings);
    expect(input.actions[0].reason).toContain('google_cloud_run_v2_service_iam_member.web_iap');
    const risk = 'This change starts sending incident emails to a new address and can incur charges.';
    const extra = warnings[2] + ' Existing alerts will be deleted.';
    const caution = beforeApproval(decision({ ...input, warnings: [...warnings, risk, extra] }));
    expect(caution).toContain(risk);
    expect(caution).toContain(extra.slice(warnings[2].length).trim());
    expect(caution).not.toMatch(/hv_plan|hv_apply/);
    const backup = 'Runtime monitoring has no dedicated health signal for backup completion, secrets.';
    expect(beforeApproval(decision({ ...input, warnings: [backup] }))).toContain('backup completion');
  });

  it('names a sign-in change without guessing whether the saved plan enables it', () => {
    const web = step('update', 'service', 'web', {
      resource: { kind: 'service', provider: 'gcp', name: 'web' },
      reason: 'OpenTofu will update google_cloud_run_v2_service.web.',
      diff: [{ field: 'google_cloud_run_v2_service.iap_enabled' },
        { field: 'google_cloud_run_v2_service.web.iap_enabled', from: 'existing access rule', to: 'access rule changed, details not reviewed' }],
    });
    const page = decision(report([web]));
    expect(beforeApproval(page)).toContain('web');
    expect(panel(page)).toMatch(/class="single-effect">[^<]+</);
    expect(text(page)).not.toContain(web.reason);
  });

  it('explains the service permission and both directions of the Google sign-in change', () => {
    const grant = step('create', 'service', 'Google sign-in for web', {
      id: 'iap-invoker:web', resource: { kind: 'service', provider: 'gcp', name: 'Google sign-in for web' },
      reason: 'OpenTofu will create google_cloud_run_v2_service_iam_member.web_iap.',
      diff: [
        { field: 'google_cloud_run_v2_service_iam_member.web_iap.member', from: 'resource absent', to: 'Google sign-in service' },
        { field: 'google_cloud_run_v2_service_iam_member.web_iap.role', from: 'resource absent', to: 'permission to invoke this service' },
      ],
    });
    const web = (to: string) => step('update', 'service', 'web', {
      resource: { kind: 'service', provider: 'gcp', name: 'web' },
      reason: 'OpenTofu will update google_cloud_run_v2_service.web.',
      diff: [{ field: 'google_cloud_run_v2_service.web.iap_enabled', from: 'existing access rule', to }],
    });
    const summaries = ['Google sign-in required', 'Google sign-in turned off', 'access rule changed, details not reviewed']
      .map(state => beforeApproval(decision(report([grant, web(state)]))));
    expect(new Set(summaries).size).toBe(3);
    const both = panel(decision(report([grant, web('Google sign-in required')])));
    for (const index of [0, 1]) expect(both).toContain('href="#action-' + index + '"');
    expect(both).not.toContain(grant.reason);
  });

  it.each(['gcp', 'aws', 'azure'])('keeps %s operations and data loss visible without narrating the engine in any disclosure', provider => {
    const reason = 'OpenTofu will create db.new, delete db.old. This removes the existing database copy archive.';
    const input = report([step('replace', 'database', 'postgres', { resource: { provider, kind: 'database', name: 'postgres' },
      reason, billable: true, dataBearing: true, requiresConfirm: true })]);
    for (const html of [decision(input), renderPlanReportHtml(input)]) {
      expect(text(html)).not.toContain(reason);
      for (const address of ['db.new', 'db.old']) expect(text(html)).toContain(address);
      expect(html).toMatch(/class="action-row"[^>]+data-type="replace"/);
    }
    expect(beforeApproval(decision(input))).toContain(reason.slice(reason.indexOf('This removes')));
    expect(panel(decision(input))).toContain('data-badge="data"');
    expect(input.actions[0]?.requiresConfirm).toBe(true);
  });

  it('shows one first-step service as a plain change, then the approve button, with no counts or provider IDs', () => {
    const reason = "Create only this environment's empty web instance under accepted service bd3d9221-aefa-4668-871c-e3fd029a6a01; preserve other environments";
    const warning = 'Using API_KEY from the shared .env. Check it is right for "staging".';
    const later = 'First step only: this plan only sets up the service "web". A second plan then covers the bucket "media", for you to approve separately.';
    const local = decision(report([step('noop', 'database', 'existing', { dataBearing: true }), step('create', 'service', 'web', { reason, billable: true, requiresConfirm: true })], { scope: 'hosting-bindings', warnings: [warning, later] }));
    const explanation = beforeApproval(local);
    expect(local).toMatch(/<h1>[^<]*web[^<]*<\/h1>/);
    expect(panel(local)).not.toMatch(/class="headline"|data-badge=/);
    // The provider's own ID stays with the action's details, not in the sentence the reader decides on.
    expect(explanation).not.toContain('bd3d9221');
    expect(text(local.slice(local.indexOf('id="review"')))).toContain('bd3d9221-aefa-4668-871c-e3fd029a6a01');
    for (const field of ['staging', 'API_KEY']) expect(explanation).toContain(field);
    expect(explanation).not.toContain('media');
    expect(local.slice(local.indexOf('id="approval"'))).toContain('media');
    expect(local).toContain('aria-describedby="approval-note"');
  });
  it('puts the effect on visitors before approval only when the plan deletes the public web service', () => {
    const cloudAction = (name: string, address: string) => step('destroy', 'service', name, {
      id: 'service:' + name, resource: {kind: 'service', name, provider: 'aws'}, reason: 'OpenTofu will delete ' + address + '.',
    });
    const actual = cloudAction('storefront', 'aws_ecs_express_gateway_service.storefront');
    const preview = (action: unknown) => describeCloudChanges(report([action]).actions[0]);
    expect(preview(actual)?.title).toContain('storefront');
    expect(panel(decision(report([actual])))).toContain('class="single-effect removal-effect"');
    const instructionsOnly = cloudAction('storefront', 'aws_ecs_task_definition.storefront');
    expect(preview(instructionsOnly)?.title).toBeUndefined();
    const updatesGateway = { ...actual, reason: 'OpenTofu will update aws_ecs_express_gateway_service.storefront, delete aws_ecs_task_definition.storefront.' };
    expect(preview(updatesGateway)?.title).toBeUndefined();
    expect(preview({ ...actual, verified: false })).toBeUndefined();
  });
  it('suggests testing email after a small change to the app’s SendGrid sending key', () => {
    const key = step('update', 'secret', 'SENDGRID_API_KEY', {
      reason: 'Converge delegated secret SENDGRID_API_KEY from an explicit plan input owned by the app owner',
    });
    const extra = step('update', 'service', 'worker');
    for (const actions of [[key], [key, extra, step('noop', 'service', 'web')]]) {
      const plan = report(actions);
      const local = decision(plan);
      const followUp = renderPlanNotices(plan).followUp;
      expect(followUp).toBeTruthy();
      expect(panel(local)).not.toContain(followUp);
      expect(local.slice(local.indexOf('id="approval"'))).toContain(followUp);
      expect(renderPlanReportHtml(plan)).toContain(followUp);
    }
    for (const plan of [
      report([key, extra, step('create', 'service', 'jobs')]), report([key], { blocked: ['Missing input'] }),
      report([{ ...key, type: 'noop' }]), report([{ ...key, type: 'destroy' }]),
      report([{ ...key, reason: 'Accept the value already in use. Nothing is written.' }]),
      report([step('update', 'secret', 'HYPERVIBE_SENDGRID_API_KEY')]),
      report([step('update', 'secret', 'SENDGRID_INBOUND_WEBHOOK_PUBLIC_KEY')]),
    ]) expect(renderPlanNotices(plan).followUp).toBe('');
  });

  it('keeps a data warning for one proposed action on both the approval and export', () => {
    const input = report([step('update', 'database', 'archive', { dataBearing: true, billable: true, requiresConfirm: true })]);
    const preview = (plan: PlanReport) => [panel(decision(plan)), renderPlanReportHtml(plan).split('id="resource-map"')[0]];
    const withoutCost = preview({ ...input, actions: [{ ...input.actions[0], billable: false }] });
    preview(input).forEach((html, index) => {
      expect(html).toContain('data-badge="data"');
      expect(html).not.toContain('data-badge="confirm"');
      expect(text(html)).not.toBe(text(withoutCost[index]));
    });
  });

  it.each([
    ['gcp', 'create', 'Secret Manager', 'staging-session-secret'],
    ['gcp', 'update', 'Secret Manager', 'staging-session-secret'],
    ['aws', 'create', 'Parameter Store', '/sample/staging/SESSION_SECRET'],
    ['azure', 'create', 'Key Vault', 'sample-vault/staging-session-secret'],
  ])('explains generation of a session key on %s for a %s action', (provider, type, store, destination) => {
    const reason = `Hypervibe will generate SESSION_SECRET and store it in ${store} (${destination}).`;
    const action = step(type, 'secret', 'SESSION_SECRET', { resource: { kind: 'secret', name: 'SESSION_SECRET', provider }, reason });
    const input = report([action]);
    const html = decision(input);
    for (const summary of [beforeApproval(html), row(renderPlanReportHtml(input), 'secret:SESSION_SECRET')]) {
      expect(summary).toContain(store);
      expect(summary).not.toContain(destination);
      expect(summary).not.toContain('SESSION_SECRET');
    }
    expect(html).toContain(reason);
    const unknown = 'The owner must choose which value to keep.';
    expect(beforeApproval(decision(report([{ ...action, reason: unknown }])))).toContain(unknown);
  });
  it.each(['gcp', 'aws', 'azure'])('keeps the resource map reachable on short %s plans without extra filters', provider => {
    const steps = ['web', 'worker', 'jobs', 'cron'].map(name => step('create', 'service', name, { resource: { kind: 'service', name, provider } }));
    for (const length of [1, 3, 4]) {
      const input = report(steps.slice(0, length));
      const local = decision(input);
      expect(local.indexOf('id="approval"')).toBeLessThan(local.indexOf('class="plan-details"'));
      expect(local).toContain('class="plan-details"');
      for (const page of [local, renderPlanReportHtml(input)]) {
        expect(page).toContain('id="resource-map"');
        expect(page).toContain('href="#group-0"');
        expect(page).toContain('id="group-0"');
        expect(page).toContain('href="#resource-map"');
        expect(page.includes('id="search"')).toBe(length > 3);
      }
    }
    expect(decision(report([step('noop', 'service', 'web')]))).not.toContain('id="resource-map"');
  });

  it('explains the saved Google database permission change before asking for approval', () => {
    const id = 'database-host-access:sample';
    const header = 'Change Google IAM access only to Cloud SQL instance sample-host:us-central1:shared-db. ';
    const account = ' for serviceAccount:runtime@sample-app.iam.gserviceaccount.com.';
    const plan = (clauses: string[]) => report([step('update', 'project', 'sample-host', {
      id, requiresConfirm: true, resource: { kind: 'project', name: 'sample-host', provider: 'gcp' },
      reason: header + clauses.map(clause => clause + account).join(' '),
    })], { warnings: ['Run hv_plan again after this step to continue the database attachment or removal.'] });
    const input = plan(['Grant roles/cloudsql.client', 'Grant roles/cloudsql.instanceUser']);
    const local = decision(input);
    for (const summary of [beforeApproval(local), row(local, id)]) {
      expect(summary).toContain('staging');
      expect(summary).not.toMatch(/sample-host|cloudsql\.|serviceAccount:|hv_plan/);
    }
    expect(local.split('class="detail"').at(-1)).toContain(header + 'Grant roles/cloudsql.client' + account);
    const effects = [
      ['Grant roles/cloudsql.client'], ['Remove roles/cloudsql.client'],
      ['Remove roles/cloudsql.instanceUser'], ['Grant roles/cloudsql.instanceUser'],
      ['Grant roles/cloudsql.client', 'Remove roles/cloudsql.instanceUser'],
    ].map(clauses => beforeApproval(decision(plan(clauses))));
    expect(new Set([...effects, beforeApproval(local)]).size).toBe(6);
    expect(beforeApproval(decision(plan(['Grant roles/cloudsql.client', 'Grant roles/cloudsql.admin'])))).toContain('roles/cloudsql.admin');
    const action = input.actions[0]!;
    for (const other of [{ ...action, verified: false }, { ...action, reason: action.reason!.replace('instance ', 'project ') },
      { ...action, reason: action.reason!.replace('runtime@', 'second@') }]) {
      const summary = beforeApproval(decision({ ...input, actions: [other] }));
      expect(summary).toContain('roles/cloudsql.client');
      expect(summary).not.toBe(beforeApproval(local));
    }
  });

  it.each(['update', 'destroy'])('explains a saved shared database login %s without asking the reader to decode identifiers', type => {
    const reason = (type === 'destroy' ? 'Remove ' : 'Create ') + 'hv_tenant_aaaaaaaaaa and worker@app.iam for this tenant on live (hv-db-01234). The owner application keeps its existing logins. Other connections may be interrupted.';
    const input = report([step(type, 'environment', 'live', { id: 'database-host:logins', resource: { kind: 'environment', name: 'live', provider: 'gcp' }, reason, requiresConfirm: true })]);
    const local = decision(input);
    for (const summary of [beforeApproval(local), row(local, 'database-host:logins')]) {
      for (const target of ['staging', 'live']) expect(summary).toContain(target);
      expect(summary).not.toMatch(/hv_tenant|worker@app|hv-db-/);
      expect(summary).toContain(reason.slice(reason.indexOf('Other connections')));
    }
    expect(local).toMatch(new RegExp('data-action="database-host:logins" data-type="' + type + '"'));
    expect(local).toContain(reason);
    expect(local.slice(local.indexOf('id="action-0"'))).not.toMatch(/^.*?<details open>/s);
  });
  it('describes the restore check and its source load in the approval view', () => {
    const reason = 'Read staging and test a restore in temporary PostgreSQL 16. Staging keeps using its original database. The job can increase read load.';
    const input = report([step('create', 'database', 'restore-rehearsal', { id: 'database-host:rehearse-restore',
      resource: { kind: 'database', name: 'restore-rehearsal', provider: 'gcp' }, reason, requiresConfirm: true, billable: true })]);
    const view = decision(input);
    expect(beforeApproval(view)).toContain(reason.slice(reason.indexOf('The job')));
    expect(view).toMatch(/data-action="database-host:rehearse-restore"[^>]*data-requires-confirmation="true"/);
  });
  it.each([
    ['aws', "Hypervibe will create preview's database hv_db_1122 on Aurora cluster hv_cluster_1122 with the app's login and store that login in Parameter Store, before any service starts.", 'Parameter Store'],
    ['azure', "Hypervibe will create preview's database and login on hv-server-1122, and store DATABASE_URL in Key Vault. The server stays closed to the internet: the step runs as a short job inside the project's private network.", 'Key Vault'],
    ['azure', "Hypervibe will create preview's database and login on hv-server-1122, and a read-only login for the worker's scale rule, and store DATABASE_URL in Key Vault. The server stays closed to the internet: the step runs as a short job inside the project's private network.", 'read-only'],
  ])('explains the %s database and app login using its saved settings', (provider, recorded, detail) => {
    const warning = 'Allow a maintenance window for this change.';
    const reason = recorded + ' ' + warning;
    const input = makePlanReport({ planId: 'access', project: 'Example', environment: 'preview', scope: 'full', actions: [
      step('create', 'secret', 'DATABASE_URL', { id: 'database-login:postgres', resource: { provider, kind: 'secret', name: 'DATABASE_URL' }, reason }),
    ] });
    for (const summary of [beforeApproval(decision(input)), row(renderPlanReportHtml(input), 'database-login:postgres')]) {
      expect(summary).toContain('preview');
      expect(summary).toContain(detail);
      expect(summary).toContain(warning);
      expect(summary).not.toMatch(/hv_db|hv_cluster|hv-server|DATABASE_URL/);
    }
  });
  it('lists every change of a plan beside the approve button instead of counting them', () => {
    const names = ['web', 'worker', 'jobs', 'cron', 'mail', 'search'];
    const steps = [...names.map(name => step('create', 'service', name, { billable: name === 'web', requiresConfirm: true })),
      step('destroy', 'cache', 'old', { dataBearing: true, requiresConfirm: true })];
    const explanation = beforeApproval(decision(report(steps)));
    for (const name of names) expect(explanation).toContain(name);
    expect(explanation.indexOf('old')).toBeLessThan(explanation.indexOf('web'));
    const overview = panel(decision(report(steps)));
    expect(overview.match(/href="#action-\d+"/g)).toHaveLength(3);
    expect(overview).toContain('data-badge="data"');
    expect(overview).not.toContain('class="headline"><span>');

    // For a long list, the page previews three groups and says how many changes there are and what they involve.
    const many = Array.from({ length: 14 }, (_, index) => step('create', 'service', 'app' + index, { billable: true, verified: false }));
    const long = beforeApproval(decision(report(many)));
    const preview = panel(decision(report(many)));
    expect(preview).toMatch(/data-badge="cost"[^>]*>14\b/);
    expect(preview).toContain('href="#review"');
    expect(long).toContain('app2');
    expect(long).not.toContain('app3');
    expect(long).not.toContain('app12');
  });
  it('abbreviates release IDs and keeps private implementation detail out of the decision', () => {
    const sha = 'b76ba9048dad725f939481e445b87983d3920133';
    const release = beforeApproval(decision(report([step('update', 'service', 'web', {
      reason: `Build ${sha} (${sha}) and release it to web; only the running image changes.`,
    })])));
    expect(release).toContain('b76ba90');
    expect(release).not.toContain(sha);
    const raw = 'Converge delegated secret API_KEY from an explicit plan input owned by github:example';
    const page = decision(report([step('update', 'secret', 'API_KEY', { reason: raw })]));
    expect(beforeApproval(page)).not.toContain('github:example');
    expect(text(page.slice(page.indexOf('class="plan-details"')))).toContain(raw);
  });
  it('keeps the planner’s working notes and reference facts out of the decision, and anything unfamiliar in it', () => {
    const note = 'Applied deployment-contract sync is deferred until the reviewed CI configuration is merged and re-observed.';
    const unfamiliar = 'A new provider warning.';
    const input = { ...report([step('create', 'service', 'web')], { warnings: [note, 'Loaded 4 deploy env var(s) from /app/.env.', unfamiliar] }),
      cloudTarget: { provider: 'gcp' as const, projectId: 'example-project-123456' } };
    const page = decision(input);
    expect(beforeApproval(page)).toContain(unfamiliar);
    expect(beforeApproval(page)).not.toContain(note);
    expect(page.slice(page.indexOf('id="approval"'))).toContain(note);
    const decided = page.slice(0, page.indexOf('class="plan-details"'));
    expect(decided).not.toContain('example-project-123456');
    expect(page.slice(page.indexOf('class="plan-details"'))).toContain('example-project-123456');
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
    expect(html).toMatch(/<h1>[^<]*Hypervibe[^<]*Field Notes[^<]*<\/h1>/);
    const firstScreen = html.split('<details class="plan-details"')[0]!;
    expect(beforeApproval(firstScreen)).toContain('field-notes-app');
    expect(firstScreen.match(/<button type="submit"/g)).toHaveLength(1);
    expect(firstScreen).not.toMatch(/service-\d|ABCDEF-123456-ABCDEF|class="headline"/);
    expect(html).toContain('class="plan-details"');
    expect(html).toContain('ABCDEF-123456-ABCDEF');
  });

  it('names the resource, setting and data at risk before approval and in the closed action rows', () => {
    const input = report([
      step('create', 'queue', 'receipts'),
      step('update', 'service', 'checkout', { diff: [{ field: 'workloadKind', from: 'web', to: 'worker' }] }),
      step('destroy', 'database', 'archive', { dataBearing: true, billable: true }),
    ]);
    const local = decision(input), exported = renderPlanReportHtml(input);
    for (const html of [local, exported]) {
      expect(row(html, 'queue:receipts')).toContain('receipts');
      expect(row(html, 'service:checkout')).toMatch(/web.*worker/i);
      expect(html).toMatch(/data-action="database:archive" data-type="destroy"/);
      expect(row(html, 'database:archive')).toContain('archive');
    }
    const explanation = beforeApproval(local);
    for (const name of ['receipts', 'checkout', 'archive']) expect(explanation).toContain(name);
    expect(explanation).toMatch(/web.*worker/i);
    expect(panel(local)).toContain('data-badge="data"');
    expect(panel(local).match(/href="#action-\d+"/g)).toHaveLength(3);
    expect(local).toMatch(/<button type="submit"[^>]*>[^<]*3\b/);
  });

  it('distinguishes removing read permission, removing a queue connection and deleting data', () => {
    const input = report([step('destroy', 'secret', 'API_KEY', { id: 'secret-runtime-access:API_KEY' }),
      step('destroy', 'queue', 'emails', { id: 'queue:emails:destroy', verified: false,
        reason: 'Queue "emails" was removed from the spec; clearing the binding (postgres tables are app-managed and untouched)' })]);
    const html = renderPlanReportHtml(input);
    expect(html).toContain('data-action="secret-runtime-access:API_KEY" data-type="revoke"');
    expect(html).toContain('data-action="queue:emails:destroy" data-type="disconnect"');
    expect(html).not.toMatch(/<li [^>]*data-type="destroy"/);
  });

  it('keeps an existing deployment problem visible beside the setting that would change', () => {
    const changed = step('update', 'service', 'web', { reason: 'The latest deployment failed.',
      diff: [{ field: 'public', from: 'false', to: 'true' }] });
    const summary = beforeApproval(decision(report([changed])));
    expect(summary).toMatch(/private.*public/);
    expect(summary).toContain(changed.reason);
  });

  it('keeps later destructive actions visible when a long plan has more steps than fit beside approval', () => {
    const creates = ['web', 'worker', 'jobs', 'metrics', 'images'].map(name => step('create', 'service', name));
    const html = decision(report([...creates, step('replace', 'volume', 'uploads', { dataBearing: true })]));
    expect(beforeApproval(html)).toMatch(/uploads/);
    // Six changes fit beside approval, so each is named there and none is left to a count.
    for (const name of ['web', 'worker', 'jobs', 'metrics', 'images']) expect(beforeApproval(html)).toContain(name);
    expect(panel(html)).toContain('data-badge="data"');
  });

  it('previews long lists of settings and links to the complete explanation', () => {
    const settings = ['A', 'B', 'C', 'D', 'E'].map(name => ({ field: 'env:' + name }));
    const html = decision(report([step('update', 'service', 'web', { diff: settings })]));
    const preview = beforeApproval(html);
    expect(preview).not.toMatch(/\bE\b/);
    expect(html.split('class="plan-details"')[1]).toMatch(/\bE\b/);
  });

  it.each([['create', 'create'], ['destroy', 'delete'], ['replace', 'replace']] as const)(
    'preserves the proposed %s operation for a cloud component it cannot name', (type, operation) => {
      const address = 'google_storage_bucket.storage_uploads';
      const input = report([step(type, 'storage', 'uploads', {
        reason: 'OpenTofu will ' + operation + ' ' + address + '.',
        resource: {kind: 'storage', name: 'uploads', provider:'gcp'}, metadata: {engineSegment: {addresses:[address]}},
      })]);
      expect(renderPlanReportHtml(input)).toContain('data-action="storage:uploads" data-type="' + type + '"');
    });
});

describe('the approval page after a click-through of real saved plans', () => {
  const act = (id: string, name: string, extra: Partial<PlanReportAction> = {}): PlanReportAction => ({
    id, name, kind: 'secret', provider: 'gcp', type: 'update', verified: true,
    requiresConfirm: false, billable: false, dataBearing: false, addresses: [], fields: [], dependsOn: [], ...extra,
  });
  const plan = (actions: PlanReportAction[], warnings: string[] = []): PlanReport =>
    ({ planId: 'saved-id', project: 'Example', scope: 'infrastructure-engine', blocked: [], warnings, actions });
  const page = (input: PlanReport) => reviewDetail({ id: input.planId, kind: 'plan', title: 'Deployment plan', project: input.project, report: input,
    details: [], aliases: [], status: 'Awaiting approval', approval: { digest: 'd' } }, '/v/', '/v/r/x', [], 'csrf');

  it('names a group of changes as their own titles do, and links to the first of them', () => {
    const adopted = ['a', 'b', 'c'].map(name => act('secret:' + name, name, { addresses: ['google_secret_manager_secret.' + name],
      reason: `OpenTofu will adopt the explicitly selected existing google_secret_manager_secret.${name}.` }));
    const html = page(plan([act('service:web', 'web', { kind: 'service' }), ...adopted]));
    expect(html).toContain('href="#action-1"');
    expect(describePlanAction(adopted[0]).group).toBe('adopt');
    const updated = adopted.map(item => ({ ...item, reason: item.reason!.slice(0, -1) + ' and update its settings.' }));
    expect(describePlanAction(updated[0]).group).toBe('adopt-update');
    const ordinary = act('secret:d', 'd');
    expect(describePlanAction(ordinary).group).toBe('update');
    const mixed = panel(page(plan([adopted[0], updated[1], ordinary])));
    for (const index of [0, 1, 2]) expect(mixed).toContain('href="#action-' + index + '"');
  });

  it.each(['aws', 'azure', 'gcp'])('keeps an unverified %s permission change beside the decision', provider => {
    const html = page(plan([act('database:postgres', 'postgres', { kind: 'database', provider,
      fieldChanges: ['Change access from existing access rule to access rule changed, details not reviewed.'] })]));
    expect(panel(html)).toMatch(/class="single-effect">[^<]+</);
  });

  it('explains who can manage worker workflows and keeps the exact grant in the details', () => {
    const address = 'google_project_iam_member.grant_f4c41139';
    const name = 'serviceAccount:hypervibe-deploy@sample-project.iam.gserviceaccount.com roles/workflows.editor';
    const saved = { ...plan([act('project-setup:google_project_iam_member:grant_f4c41139', name, {
      kind: 'project', type: 'create', addresses: [address], reason: `OpenTofu will create ${address}.`,
      fieldChanges: ['Change access from resource absent to access rule added, details not reviewed.'],
    })]), scope: 'Google Cloud project setup', cloudTarget: { provider: 'gcp' as const, projectId: 'sample-project' } };
    const html = page(saved);
    expect(html).toContain('data-action="' + saved.actions[0].id + '" data-type="grant"');
    expect(beforeApproval(html)).not.toContain(name);
    expect(html.slice(html.indexOf('id="review"'))).toContain(name);
    expect(renderPlanReportHtml(saved)).toContain(name);
    const mismatchedTarget = page({ ...saved, cloudTarget: { provider: 'gcp', projectId: 'other-project' } });
    expect(beforeApproval(mismatchedTarget)).toContain(name);
  });

  it('keeps a read-only verification distinct from a repair on saved reviews and exports', () => {
    const reasons = ['Make database connection aliases reference the existing issuer password without changing SQL authentication or deploying.',
      'Verify the original database alias repair without repeating an uncertain write.'];
    const plans = reasons.map(reason => plan([act('database-credential-aliases:original', 'postgres', { kind: 'database', provider: 'railway', reason })]));
    for (const render of [page, renderPlanReportHtml]) {
      const summaries = plans.map(saved => row(render(saved), saved.actions[0].id));
      expect(new Set(summaries).size).toBe(2);
    }
    expect(plans.map(saved => saved.actions[0].reason)).toEqual(reasons);
  });

  it('shows a plan saved by an earlier build in today’s words', () => {
    const html = page(plan([act('service:web', 'web', { kind: 'service', type: 'create' })], [
      'New service "web" will receive the managed database contract through DATABASE_URL. Hypervibe can verify variable attachment but cannot prove application code consumes it; declare service.databaseEnvAliases for legacy runtime names.',
      'First step only: this plan only sets up the service "web". The rest of "staging" cannot be planned until that exists. After this plan is applied, a second plan covers the bucket "media", the bucket "media", the database "postgres" and 3 secrets; it is shown for approval before anything in it is created.',
    ]));
    expect(beforeApproval(html)).toContain('DATABASE_URL');
    expect(beforeApproval(html)).not.toContain('media');
    const later = html.slice(html.indexOf('id="approval"'));
    for (const target of ['media', 'postgres']) expect(later).toContain(target);
  });

  it('puts the button straight after what must be weighed, and what comes next after the button', () => {
    const html = page(plan([act('service:web', 'web', { kind: 'service', type: 'create' })], [
      'First step only: this plan only sets up the service "web". A second plan then covers 3 secrets, for you to approve separately.',
      'Loaded 3 values from .env.', 'Something unfamiliar the reader should weigh.',
    ]));
    const at = (text: string) => { const index = html.indexOf(text); expect(index, text).toBeGreaterThan(-1); return index; };
    expect(at('Something unfamiliar the reader should weigh.')).toBeLessThan(at('id="approval"'));
    expect(at('id="approval"')).toBeLessThan(at('Loaded 3 values from .env.'));
  });
});
