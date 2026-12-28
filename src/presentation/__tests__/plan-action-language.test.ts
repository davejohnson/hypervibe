import { describe, expect, it } from 'vitest';
import { makePlanReport, type PlanReport, type PlanReportAction } from '../../domain/plan/plan-report.js';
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
  it('preserves recipient addresses and resource names that happen to contain an engine name', () => {
    const input = report([step('update', 'service', 'opentofu', {
      reason: 'OpenTofu will update google_cloud_run_v2_service.opentofu. Google Cloud will email opentofu@example.test.',
    })], { warnings: ['Access is moving to Team OpenTofu.'] });
    for (const html of [decision(input), renderPlanReportHtml(input)]) {
      expect(text(html)).toContain('opentofu@example.test');
      expect(text(html)).toContain('Update google_cloud_run_v2_service.opentofu.');
      expect(text(html)).toContain('Access is moving to Team OpenTofu.');
      expect(text(html)).not.toContain('OpenTofu will');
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
      expect(text(html)).not.toMatch(/Check before you approve|incident emails|dedicated health signal|hv_plan|hv_apply|OpenTofu|Infrastructure engine/i);
      expect(text(html)).toContain('Add permission for Google sign-in on “web”');
      expect(text(html)).toContain('The plan does not identify the account receiving access.');
      expect(text(html)).not.toContain('resource absent');
      expect(html).toContain('No separate alerts for Google sign-in for web, release command, secrets.');
    }
    expect(beforeApproval(decision(input))).not.toContain('No separate alerts');
    expect(input.warnings).toEqual(warnings);
    expect(input.actions[0]?.reason).toContain('OpenTofu will create');
    const risk = 'This change starts sending incident emails to a new address and can incur charges.';
    const extra = warnings[2] + ' Existing alerts will be deleted.';
    const caution = beforeApproval(decision({ ...input, warnings: [...warnings, risk, extra] }));
    expect(caution).toContain(risk);
    expect(caution).toContain('Existing alerts will be deleted.');
    expect(caution).not.toMatch(/hv_plan|hv_apply/);
    const backup = 'Runtime monitoring has no dedicated health signal for backup completion, secrets.';
    expect(beforeApproval(decision({ ...input, warnings: [backup] }))).toContain('No separate alerts for backup completion, secrets.');
  });

  it('names a sign-in change without guessing whether the saved plan enables it', () => {
    const web = step('update', 'service', 'web', {
      resource: { kind: 'service', provider: 'gcp', name: 'web' },
      reason: 'OpenTofu will update google_cloud_run_v2_service.web.',
      diff: [{ field: 'google_cloud_run_v2_service.iap_enabled' },
        { field: 'google_cloud_run_v2_service.web.iap_enabled', from: 'existing access rule', to: 'access rule changed, details not reviewed' }],
    });
    const page = decision(report([web]));
    expect(beforeApproval(page)).toContain('Change Google sign-in for “web”');
    expect(beforeApproval(page)).toContain('The plan does not say whether sign-in will be required.');
    expect(text(page)).not.toMatch(/OpenTofu|Update the service that runs the app/);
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
    const preview = beforeApproval(decision(report([grant, web('Google sign-in required')])));
    expect(preview).toContain('Google’s sign-in service can forward requests to this app.');
    expect(preview).toContain('Visitors will need to sign in with an approved Google account.');
    expect(preview).not.toMatch(/resource absent|unknown|OpenTofu|permission to invoke/);
    expect(beforeApproval(decision(report([web('Google sign-in turned off')])))).toContain('Google will no longer check visitors');
  });

  it.each(['gcp', 'aws', 'azure'])('keeps %s operations and data loss visible without narrating the engine in any disclosure', provider => {
    const reason = 'OpenTofu will create db.new, delete db.old. This removes the existing database copy archive.';
    const input = report([step('replace', 'database', 'postgres', { resource: { provider, kind: 'database', name: 'postgres' },
      reason, billable: true, dataBearing: true, requiresConfirm: true })]);
    for (const html of [decision(input), renderPlanReportHtml(input)]) {
      expect(text(html)).not.toMatch(/OpenTofu|Engine operation/i);
      expect(text(html)).toMatch(/create db.new/i);
      expect(text(html)).toMatch(/delete db.old/i);
      expect(text(html)).toContain('This removes the existing database copy archive.');
      expect(text(html)).toMatch(/charges/i);
    }
    expect(beforeApproval(decision(input))).toContain('This removes the existing database copy archive.');
    expect(input.actions[0]?.requiresConfirm).toBe(true);
  });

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
    expect(explanation).toContain('“staging” will use the shared setting for API_KEY');
    expect(local).toContain('<h3>Check before you approve</h3>');
    expect(explanation).not.toContain('A second plan then covers');
    expect(local.slice(local.indexOf('id="approval"'))).toContain('A second plan then covers the bucket &quot;media&quot;');
    expect(text(local)).toContain('Your approval covers the entire plan. Your agent can apply it immediately.');
  });
  it('puts the effect on visitors before approval only when the plan deletes the public web service', () => {
    const cloudAction = (name: string, address: string) => step('destroy', 'service', name, {
      id: 'service:' + name, resource: {kind: 'service', name, provider: 'aws'}, reason: 'OpenTofu will delete ' + address + '.',
    });
    const actual = cloudAction('storefront', 'aws_ecs_express_gateway_service.storefront');
    const firstScreen = beforeApproval(decision(report([actual])));
    expect(firstScreen).toContain('Visitors will no longer be able to reach');
    expect(firstScreen).toContain('Delete the “storefront” web service');
    const instructionsOnly = cloudAction('storefront', 'aws_ecs_task_definition.storefront');
    expect(beforeApproval(decision(report([instructionsOnly])))).not.toContain('Visitors will no longer');
    const updatesGateway = { ...actual, reason: 'OpenTofu will update aws_ecs_express_gateway_service.storefront, delete aws_ecs_task_definition.storefront.' };
    expect(beforeApproval(decision(report([updatesGateway])))).not.toMatch(/Delete the “storefront” web service|Visitors will no longer/);
    expect(beforeApproval(decision(report([{...actual, verified: false}])))).not.toContain('Visitors will no longer');
  });
  it('suggests testing email after a small change to the app’s SendGrid sending key', () => {
    const key = step('update', 'secret', 'SENDGRID_API_KEY', {
      reason: 'Converge delegated secret SENDGRID_API_KEY from an explicit plan input owned by the app owner',
    });
    const extra = step('update', 'service', 'worker');
    const check = 'send a test email from the app to your own inbox and check that it arrives';
    for (const actions of [[key], [key, extra, step('noop', 'service', 'web')]]) {
      const plan = report(actions);
      const local = decision(plan);
      expect(beforeApproval(local)).toContain('the key the app uses to send email through SendGrid');
      expect(beforeApproval(local)).not.toContain('Uses the value you supplied');
      expect(beforeApproval(local)).not.toContain(check);
      expect(text(local.slice(local.indexOf('id="approval"')))).toContain(check);
      expect(text(renderPlanReportHtml(plan))).toContain(check);
    }
    for (const plan of [
      report([key, extra, step('create', 'service', 'jobs')]), report([key], { blocked: ['Missing input'] }),
      report([{ ...key, type: 'noop' }]), report([{ ...key, type: 'destroy' }]),
      report([{ ...key, reason: 'Accept the value already in use. Nothing is written.' }]),
      report([step('update', 'secret', 'HYPERVIBE_SENDGRID_API_KEY')]),
      report([step('update', 'secret', 'SENDGRID_INBOUND_WEBHOOK_PUBLIC_KEY')]),
    ]) expect(text(decision(plan))).not.toContain(check);
  });

  it('keeps a data warning for one proposed action on both the approval and export', () => {
    const input = report([step('update', 'database', 'archive', { dataBearing: true, billable: true, requiresConfirm: true })]);
    for (const html of [beforeApproval(decision(input)), text(renderPlanReportHtml(input)).split('Resource map')[0]!]) {
      expect(html).toContain('1 holds data');
      expect(html).toMatch(/incur charges/);
      expect(html).not.toMatch(/1 proposed action|1 flagged for confirmation|1 may incur charges/);
    }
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
      expect(summary).toContain('Generate a key to protect sign-in sessions');
      expect(summary).toContain('store the key in ' + store);
      expect(summary).not.toMatch(/SESSION_SECRET|staging-session-secret|sign everyone out/i);
    }
    expect(html).toContain(reason);
    const unknown = 'The owner must choose which value to keep.';
    expect(beforeApproval(decision(report([{ ...action, reason: unknown }])))).toContain(unknown);
    expect(beforeApproval(decision(report([{ ...action, reason: unknown }])))).not.toContain('Generate a key');
  });
  it.each(['gcp', 'aws', 'azure'])('keeps the resource map reachable on short %s plans without extra filters', provider => {
    const steps = ['web', 'worker', 'jobs', 'cron'].map(name => step('create', 'service', name, { resource: { kind: 'service', name, provider } }));
    for (const length of [1, 3, 4]) {
      const input = report(steps.slice(0, length));
      const local = decision(input);
      expect(local.indexOf('id="approval"')).toBeLessThan(local.indexOf('<summary>Resource map and plan details</summary>'));
      expect(local).toContain('<summary>Resource map and plan details</summary>');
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
    for (const summary of [beforeApproval(local), text(renderPlanReportHtml(input)).split('Resource map')[0]!, row(local, id)]) {
      expect(summary).toContain('Allow database access for “staging”');
      expect(summary).toContain('connect to the shared server and sign in with its Google account');
      expect(summary).not.toMatch(/sample-host|cloudsql\.|serviceAccount:|hv_plan|Check before you approve/);
    }
    expect(local.split('class="detail"').at(-1)).toContain(header + 'Grant roles/cloudsql.client' + account);
    expect(local).toContain('Database access');
    expect(beforeApproval(decision(plan(['Remove roles/cloudsql.client'])))).toContain('loses permission to connect to the shared server');
    expect(beforeApproval(decision(plan(['Grant roles/cloudsql.client'])))).not.toContain('sign in');
    const loginOnly = beforeApproval(decision(plan(['Remove roles/cloudsql.instanceUser'])));
    expect(loginOnly).toContain('loses permission to sign in to the shared server with its Google account');
    expect(loginOnly).not.toContain('permission to connect');
    const mixed = beforeApproval(decision(plan(['Grant roles/cloudsql.client', 'Remove roles/cloudsql.instanceUser'])));
    expect(mixed).toContain('gains permission to connect');
    expect(mixed).toContain('loses permission to sign in');
    expect(beforeApproval(decision(plan(['Grant roles/cloudsql.client', 'Grant roles/cloudsql.admin'])))).toContain('roles/cloudsql.admin');
    const action = input.actions[0]!;
    for (const other of [{ ...action, verified: false }, { ...action, reason: action.reason!.replace('instance ', 'project ') },
      { ...action, reason: action.reason!.replace('runtime@', 'second@') }]) {
      const summary = beforeApproval(decision({ ...input, actions: [other] }));
      expect(summary).toContain('roles/cloudsql.client');
      expect(summary).not.toContain('Allow database access');
    }
  });

  it.each(['update', 'destroy'])('explains a saved shared database login %s without asking the reader to decode identifiers', type => {
    const reason = (type === 'destroy' ? 'Remove ' : 'Create ') + 'hv_tenant_aaaaaaaaaa and worker@app.iam for this tenant on live (hv-db-01234). The owner application keeps its existing logins. Other connections may be interrupted.';
    const input = report([step(type, 'environment', 'live', { id: 'database-host:logins', resource: { kind: 'environment', name: 'live', provider: 'gcp' }, reason, requiresConfirm: true })]);
    const local = decision(input);
    for (const summary of [beforeApproval(local), text(renderPlanReportHtml(input)).split('Resource map')[0]!, row(local, 'database-host:logins')]) {
      expect(summary).toContain('database logins for “staging”');
      expect(summary).toContain('server shared with “live”');
      expect(summary).not.toMatch(/hv_tenant|worker@app|hv-db-|for this tenant/);
      expect(summary).toContain('Other connections may be interrupted.');
      if (type === 'destroy') expect(summary).toContain('lose access');
    }
    expect(local).toContain('Database access');
    expect(local).toContain(reason);
    expect(local.slice(local.indexOf('id="action-0"'))).not.toMatch(/^.*?<details open>/s);
  });
  it('describes the restore check and its source load in the approval view', () => {
    const reason = 'Read staging and test a restore in temporary PostgreSQL 16. Staging keeps using its original database. The job can increase read load.';
    const input = report([step('create', 'database', 'restore-rehearsal', { id: 'database-host:rehearse-restore',
      resource: { kind: 'database', name: 'restore-rehearsal', provider: 'gcp' }, reason, requiresConfirm: true, billable: true })]);
    const view = decision(input);
    expect(text(view)).toContain('Test restoring the existing database into a temporary copy');
    expect(text(view)).toContain('The job can increase read load');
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
    for (const summary of [beforeApproval(decision(input)), text(renderPlanReportHtml(input)).split('Resource map')[0]!]) {
      expect(summary).toContain('database and app login for “preview”');
      expect(summary).toContain(detail);
      expect(summary).toContain(warning);
      expect(summary).not.toMatch(/hv_db|hv_cluster|hv-server|DATABASE_URL/);
    }
    expect(decision(input)).toContain('Database access');
  });
  it('lists every change of a plan beside the approve button instead of counting them', () => {
    const names = ['web', 'worker', 'jobs', 'cron', 'mail', 'search'];
    const steps = [...names.map(name => step('create', 'service', name, { billable: name === 'web', requiresConfirm: true })),
      step('destroy', 'cache', 'old', { dataBearing: true, requiresConfirm: true })];
    const explanation = beforeApproval(decision(report(steps)));
    // Like changes are told in one line that names each of them.
    expect(explanation).toContain('Add 5 app services · Railway worker, jobs, cron, mail, search');
    // The removal leads, with what it risks. The charge sits on its own line, said once and briefly.
    expect(explanation.indexOf('“old”')).toBeLessThan(explanation.indexOf('“web”'));
    expect(explanation).toMatch(/erase/);
    expect(explanation).toContain('Create the “web” app service · Railway · may incur charges');
    expect(beforeApproval(decision(report([...steps, step('update', 'secret', 'API_KEY')])))).not.toContain('no further detail');
    expect(explanation).not.toMatch(/This can incur charges|proposed action|flagged for confirmation|\d+ may incur charges|Review all/);

    // For a long list, the page previews three groups and says how many changes there are and what they involve.
    const many = Array.from({ length: 14 }, (_, index) => step('create', 'service', 'app' + index, { billable: true, verified: false }));
    const long = beforeApproval(decision(report(many)));
    expect(long).toContain('14 proposed actions.');
    expect(long).toContain('14 may incur charges');
    expect(long).toContain('See all 14 changes');
    expect(long).toContain('“app2”');
    expect(long).not.toContain('“app3”');
    expect(long).not.toContain('“app12”');
  });
  it('tells the reader the outcome in everyday words and keeps the planner’s record for the details', () => {
    const sha = 'b76ba9048dad725f939481e445b87983d3920133';
    const told = (reason: string, kind = 'service', name = 'web') => beforeApproval(decision(report([step('update', kind, name, { reason })])));
    expect(told('Converge delegated secret API_KEY from an explicit plan input owned by github:example', 'secret', 'API_KEY')).not.toMatch(/Uses the value you supplied|Converge delegated secret/);
    expect(told(`Build ${sha} (${sha}) and release it to web; only the running image changes.`)).toContain('Releases new code (b76ba90). Settings stay the same.');
    expect(told('Service configuration differs.')).not.toContain('differs');
    expect(told('Deploy the reviewed commit ' + sha)).toContain('Deploy the reviewed commit b76ba90.');
    expect(told('x', 'ci', 'deploy-branch:staging')).toContain('Update automatic deploys for “staging”');
    expect(beforeApproval(decision(report([step('create', 'domain', 'example.com. TXT')])))).toContain('Add the TXT DNS record for example.com');
    const raw = 'Converge delegated secret API_KEY from an explicit plan input owned by github:example';
    const page = decision(report([step('update', 'secret', 'API_KEY', { reason: raw })]));
    expect(text(page.slice(page.indexOf('class="plan-details"')))).toContain(raw);
  });
  it('keeps the planner’s working notes and reference facts out of the decision, and anything unfamiliar in it', () => {
    const note = 'Applied deployment-contract sync is deferred until the reviewed CI configuration is merged and re-observed.';
    const unfamiliar = 'A new provider warning.';
    const input = { ...report([step('create', 'service', 'web')], { warnings: [note, 'Loaded 4 deploy env var(s) from /app/.env.', unfamiliar] }),
      cloudTarget: { provider: 'gcp' as const, projectId: 'example-project-123456' } };
    const page = decision(input);
    expect(page).toContain('<h3>Check before you approve</h3><ul><li>' + unfamiliar + '</li></ul>');
    expect(page).toContain('<summary>Technical notes</summary><ul><li>' + note + '</li>');
    const decided = page.slice(0, page.indexOf('class="plan-details"'));
    expect(decided).not.toContain('example-project-123456');
    expect(page.slice(page.indexOf('class="plan-details"'))).toContain('example-project-123456');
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
    expect(html).toContain('<summary>Resource map and plan details</summary>');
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
    expect(local).toContain('<summary>Resource map and plan details</summary>');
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
    expect(beforeApproval(html)).toContain('web, worker, jobs, metrics, images');
    expect(beforeApproval(html)).toMatch(/uploads.*(erase|data)/i);
  });

  it('previews long lists of settings and links to the complete explanation', () => {
    const settings = ['A', 'B', 'C', 'D', 'E'].map(name => ({ field: 'env:' + name }));
    const html = decision(report([step('update', 'service', 'web', { diff: settings })]));
    const preview = beforeApproval(html);
    expect(preview).toContain('2 more setting changes');
    expect(preview).not.toContain('the E environment variable');
    expect(html.split('<summary>Resource map and plan details</summary>')[1]).toContain('the E environment variable');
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
    expect(html).toContain('<a href="#action-1">Bring 3 secrets under Hypervibe management</a>');
    expect(html).not.toContain('Update 3 secrets');
    const updated = adopted.map(item => ({ ...item, reason: item.reason!.slice(0, -1) + ' and update its settings.' }));
    expect(page(plan([act('service:web', 'web', { kind: 'service' }), ...updated])))
      .toContain('Bring 3 secrets under Hypervibe management and update their settings');
    expect(page(plan([act('service:web', 'web', { kind: 'service' }), ...['a', 'b', 'c'].map(name => act('secret:' + name, name))])))
      .toContain('<a href="#action-1">Update 3 secrets</a>');
  });

  it.each(['aws', 'azure', 'gcp'])('says an unread %s access change in plain words', provider => {
    const html = page(plan([act('database:postgres', 'postgres', { kind: 'database', provider,
      fieldChanges: ['Change access from existing access rule to access rule changed, details not reviewed.'] })]));
    expect(html).toContain('Changes an access rule. The permission details are incomplete.');
  });

  it('explains who can manage worker workflows and keeps the exact grant in the details', () => {
    const address = 'google_project_iam_member.grant_f4c41139';
    const name = 'serviceAccount:hypervibe-deploy@sample-project.iam.gserviceaccount.com roles/workflows.editor';
    const saved = { ...plan([act('project-setup:google_project_iam_member:grant_f4c41139', name, {
      kind: 'project', type: 'create', addresses: [address], reason: `OpenTofu will create ${address}.`,
      fieldChanges: ['Change access from resource absent to access rule added, details not reviewed.'],
    })]), scope: 'Google Cloud project setup', cloudTarget: { provider: 'gcp' as const, projectId: 'sample-project' } };
    const html = page(saved);
    expect(beforeApproval(html)).toContain('Let Hypervibe manage workflows in this Google Cloud project');
    expect(beforeApproval(html)).toContain('Hypervibe can create, change, and delete workflows in this project. It uses them to start workers when jobs arrive.');
    expect(beforeApproval(html)).not.toContain('has not reviewed the details');
    expect(html.slice(html.indexOf('id="review"'))).toContain(name);
    expect(renderPlanReportHtml(saved)).toContain('It uses them to start workers when jobs arrive.');
    const mismatchedTarget = page({ ...saved, cloudTarget: { provider: 'gcp', projectId: 'other-project' } });
    expect(beforeApproval(mismatchedTarget)).toContain('The permission details are incomplete.');
    expect(beforeApproval(mismatchedTarget)).not.toContain('It uses them to start workers when jobs arrive.');
  });

  it.each([
    ['Make database connection aliases reference the existing issuer password without changing SQL authentication or deploying.',
      'Use the password saved on the database service for the app’s database connection settings.'],
    ['Verify the original database alias repair without repeating an uncertain write.',
      'Check whether the earlier change to the database connection settings took effect. This step only reads the settings.'],
  ])('explains an older database connection plan on its approval page and export', (reason, expected) => {
    const saved = plan([act('database-credential-aliases:original', 'postgres', { kind: 'database', provider: 'railway', reason })]);
    for (const rendered of [page(saved), renderPlanReportHtml(saved)]) expect(rendered).toContain(expected);
    expect(saved.actions[0]?.reason).toBe(reason);
  });

  it('shows a plan saved by an earlier build in today’s words', () => {
    const html = page(plan([act('service:web', 'web', { kind: 'service', type: 'create' })], [
      'New service "web" will receive the managed database contract through DATABASE_URL. Hypervibe can verify variable attachment but cannot prove application code consumes it; declare service.databaseEnvAliases for legacy runtime names.',
      'First step only: this plan only sets up the service "web". The rest of "staging" cannot be planned until that exists. After this plan is applied, a second plan covers the bucket "media", the bucket "media", the database "postgres" and 3 secrets; it is shown for approval before anything in it is created.',
    ]));
    expect(html).toContain('The new service &quot;web&quot; gets its database address as DATABASE_URL.');
    expect(html).not.toContain('managed database contract');
    expect(html).toContain('A second plan then covers the bucket &quot;media&quot;, the database &quot;postgres&quot; and 3 secrets, for you to approve separately.');
  });

  it('puts the button straight after what must be weighed, and what comes next after the button', () => {
    const html = page(plan([act('service:web', 'web', { kind: 'service', type: 'create' })], [
      'First step only: this plan only sets up the service "web". A second plan then covers 3 secrets, for you to approve separately.',
      'Loaded 3 values from .env.', 'Something unfamiliar the reader should weigh.',
    ]));
    const at = (text: string) => { const index = html.indexOf(text); expect(index, text).toBeGreaterThan(-1); return index; };
    expect(at('Check before you approve')).toBeLessThan(at('id="approval"'));
    expect(at('id="approval"')).toBeLessThan(at('What happens next'));
    expect(at('id="approval"')).toBeLessThan(at('Technical notes'));
  });
});
