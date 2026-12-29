import { describe, expect, it } from 'vitest';
import { browserTarget, iapMembership } from '../../adapters/providers/gcp/google-private-browser.js';
import { privateClients } from '../../adapters/providers/gcp/google-private-clients.js';
import { buildGcpBootstrapConfiguration } from '../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { setupAccess, setupReport } from '../../adapters/storage/gcp-setup-report.js';
import { hydratePlanReport } from '../../domain/plan/plan-review-facts.js';
import type { PlanReport } from '../../domain/plan/plan-report.js';
import { describePlanAction } from '../plan-action-copy.js';
import { reviewDetail } from '../local-review.js';
import { renderPlanReportHtml } from '../plan-report-html.js';

const project = 'garden-preview';
const email = 'builder@example.org';
const service = 'web-a1b2c3';

function fixture(type: 'create' | 'destroy' = 'create', region = 'us-west1') {
  const target = browserTarget({ provider: 'cloudrun', projectId: project, environmentId: region,
    services: { web: { serviceId: service, resourceUid: 'uid', environmentLabel: 'staging' } } }, project, region, 'web');
  const { address, configuration } = iapMembership(target, email, false);
  const add = type === 'create';
  const action = { id: 'project-setup:' + address, type, verified: true, requiresConfirm: true,
    resource: { kind: 'project', provider: 'gcp', name: 'Browser access for ' + email + ' to ' + service + ' through Google sign-in' },
    reason: 'OpenTofu will ' + (add ? 'create ' : 'delete ') + address + '.',
    diff: [{ field: address + '.access', from: add ? 'resource absent' : 'existing access rule',
      to: add ? 'access rule added, details not reviewed' : 'resource absent' }],
    metadata: { engineSegment: { addresses: [address] } } };
  const report = setupReport({ projectId: 'local', projectName: 'Garden', gcpProjectId: project },
    { planId: 'setup-00000000-0000-4000-8000-000000000001', configuration, planned: { actions: [action] } });
  return { report, page: (source: unknown) => reviewPage(report, source), configuration };
}

function reviewPage(report: PlanReport, source: unknown) {
  return reviewDetail({ id: report.planId, kind: 'plan', title: 'Google Cloud project setup',
    project: report.project, report, setupAccess: setupAccess(report, source), details: [], aliases: [], status: 'Awaiting approval',
    approval: { digest: 'same-digest' } }, '/v/', '/v/r/example', [], 'csrf');
}

const heading = (html: string) => html.match(/<h1>([^<]+)<\/h1>/)?.[1];

describe('Google setup approvals', () => {
  it('shows the connection user beside the project in both the live and saved review', () => {
    const deploymentAccount = 'hypervibe-deploy@' + project + '.iam.gserviceaccount.com';
    const configuration = buildGcpBootstrapConfiguration({
      projectId: project, displayName: 'Garden', billingAccountName: 'ABCDEF-012345-ABCDEF',
      deployServiceAccountEmail: deploymentAccount, operatorMember: 'user:' + email,
      runtimeServiceAccountEmail: 'hypervibe-runtime@' + project + '.iam.gserviceaccount.com',
    });
    const { report } = fixture();
    const connection = { scope: 'garden/app', deploymentAccount };
    report.bootstrapConnection = connection;
    report.actions = Object.entries(configuration.resources).map(([address, mapping]) => ({
      ...report.actions[0], name: mapping.name, id: mapping.actionId, addresses: [address], reason: 'Reworded',
    }));
    const target = (page: string) => page.match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1];
    const saved = hydratePlanReport(report, { setupAccess: setupAccess(report, configuration) });
    for (const html of [reviewPage(report, configuration), renderPlanReportHtml(saved)]) {
      const header = target(html);
      expect(header).toContain(email);
      expect(header).toContain(project);
      expect(header).not.toContain('.gserviceaccount.com');
    }
    expect(target(reviewPage(report, {}))).not.toContain(email);
    expect(target(reviewPage({ ...report, bootstrapConnection: { ...connection,
      deploymentAccount: 'hypervibe-deploy@another-project.iam.gserviceaccount.com' } }, configuration))).not.toContain(email);
    expect(target(reviewPage({ ...report, actions: report.actions.map(a => ({ ...a, verified: false })) }, configuration))).not.toContain(email);
  });

  it('gets both client recipients from the service configuration, never from the review labels', () => {
    const target = browserTarget({ provider: 'cloudrun', projectId: project, environmentId: 'us-west1',
      services: { web: { serviceId: service, resourceUid: 'uid', environmentLabel: 'staging' } } }, project, 'us-west1', 'web');
    const clientId = '123-test.apps.googleusercontent.com';
    const runtime = 'hypervibe-runtime@' + project + '.iam.gserviceaccount.com';
    const { configuration } = privateClients(target, '123', { healthCheckPath: '/health', gcpIapClients: { clientId, worker: 'jobs' } },
      { workerPoolName: 'jobs-staging', resourceUid: 'worker', environmentLabel: 'staging' }, runtime);
    const report = fixture().report;
    report.actions = Object.entries(configuration.resources).map(([address, mapping]) => ({
      ...report.actions[0], name: mapping.name, id: mapping.actionId, addresses: [address], fields: [address + '.access'],
    }));
    const grants = setupAccess(report, configuration);
    expect([...grants.values()]).toMatchObject([{ account: clientId, target: service }, { account: runtime, target: service, path: '/health' }]);
    const html = reviewPage(report, configuration);
    for (const recipient of [clientId, runtime, '/health', project]) expect(html.split('<form ')[0]).toContain(recipient);
    const file = JSON.parse(JSON.stringify(configuration.files['project-setup.tf.json']));
    const key = Object.keys(file.resource.google_iap_settings)[0];
    file.resource.google_iap_settings[key].access_settings[0].oauth_settings[0].programmatic_clients.push('unreviewed');
    delete file.resource.google_iap_web_cloud_run_service_iam_member[key].condition;
    configuration.files['project-setup.tf.json'] = file;
    expect(setupAccess(report, configuration).size).toBe(0);
  });
  it.each([
    ['google_project_iam_member', 'grant', 'project'], ['google_service_account_iam_member', 'grant', 'ci'],
    ['google_storage_bucket_iam_member', 'grant', 'storage'], ['google_project_service_identity', 'create', 'project'],
    ['google_artifact_registry_repository', 'create', 'project'], ['google_future_component', 'create', 'project'],
  ])('keeps the %s description out of the project heading without losing it', (resource, operation, kind) => {
    const { report, page } = fixture();
    const action = report.actions[0];
    const address = resource + '.example';
    Object.assign(action, { kind, id: 'project-setup:' + (kind === 'ci' ? address : resource + ':example'), addresses: [address],
      fields: [address + '.access'], reason: 'OpenTofu will create ' + address + '.' });
    const titles = new Set();
    for (const name of ['Resource description A', 'Resource description B']) {
      action.name = name;
      const html = page(undefined);
      const first = html.split('<form ')[0];
      expect(heading(first)).toBeTruthy();
      expect(heading(first)).not.toContain(name);
      expect(first).toContain(name);
      expect(html).toContain('data-type="' + operation + '"');
      titles.add(heading(first));
    }
    expect(titles.size).toBe(1);
  });

  it.each(['google_project_service', 'google_project_iam_member'])('distinguishes adoption from changing %s', resource => {
    const { report, page } = fixture();
    const action = report.actions[0];
    const address = resource + '.example';
    const name = 'Saved resource';
    Object.assign(action, { id: 'project-setup:' + resource + ':example', type: 'update', name,
      addresses: [address], fieldChanges: [], fields: [] });
    const titles = new Set();
    for (const update of [false, true]) {
      action.reason = 'OpenTofu will adopt the explicitly selected existing ' + address + (update ? ' and update its settings.' : '.');
      expect(describePlanAction(action).group).toBe(update ? 'adopt-update' : 'adopt');
      const html = page(undefined);
      expect(heading(html)).not.toContain(name);
      expect(html.split('<form ')[0]).toContain(name);
      titles.add(heading(html));
    }
    expect(titles.size).toBe(2);
  });

  it('never promotes an unclassified setup description to a project name', () => {
    const { report, page } = fixture();
    const action = report.actions[0];
    Object.assign(action, { id: 'enable-apis', name: 'Cloud services', fields: [], addresses: [],
      fieldChanges: [], reason: undefined });
    for (const html of [page(undefined), renderPlanReportHtml(report)]) {
      expect(heading(html)).not.toContain(action.name);
      expect(html.match(/class="action-name">([^<]+)/)?.[1]).not.toContain(action.name);
      expect(html.split('<form ')[0]).toContain(action.name);
    }
  });

  it('keeps the named project in a whole-project removal', () => {
    const { report, page } = fixture('destroy');
    const action = report.actions[0];
    Object.assign(action, { id: 'project:railway:previous-destroy', provider: 'railway', name: 'garden-live',
      verified: false, fields: [], fieldChanges: [], addresses: [], reason: undefined });
    const html = page(undefined);
    expect(heading(html)).toContain('garden-live');
    expect(html).toContain('data-action="project:railway:previous-destroy" data-type="destroy"');
  });

  it('names the decision in the heading, keeps the recipient and destination before approval and leaves the signed report alone', () => {
    const { report, page, configuration } = fixture();
    const saved = JSON.stringify(report);
    const html = page(configuration);
    const first = html.split('<form ')[0];
    expect(heading(first)).toBeTruthy();
    expect(heading(first)).not.toContain(email);
    for (const value of [email, service, project]) expect(first).toContain('<dd>' + value + '</dd>');
    expect(first).toMatch(/class="single-effect">[^<]+</);
    expect(html).toContain('name="digest" value="same-digest"');
    expect(html).toContain('data-type="grant"');
    expect(html).toContain('roles/iap.httpsResourceAccessor');
    expect(html).not.toContain(report.actions[0].reason);
    expect(JSON.stringify(report)).toBe(saved);
    const exported = renderPlanReportHtml(report);
    expect(heading(exported)).not.toContain(email);
    expect(exported).toMatch(/class="action-row"[^>]+data-type="grant"/);
    expect(exported).toContain(email);
    const access = setupAccess(report, configuration);
    const published = renderPlanReportHtml({ ...report, actions: report.actions.map(action =>
      ({ ...action, setupAccess: access.get(action.id) })) });
    expect(published).toContain('<dd>' + email + '</dd>');
    expect(published).toContain('<dd>' + service + '</dd>');
  });

  it('distinguishes identically named services in different regions before approval', () => {
    for (const region of ['us-west1', 'us-east1']) {
      const { page, configuration } = fixture('create', region);
      const first = page(configuration).split('<form ')[0];
      expect(first).toContain('<dd>' + region + '</dd>');
    }
  });

  it('keeps the account and site beside the grant on a mixed plan', () => {
    const { report, page, configuration } = fixture();
    const single = heading(page(configuration));
    report.actions.push({ ...report.actions[0], id: 'service:web', kind: 'service', name: 'web',
      type: 'update', fields: [], fieldChanges: [], addresses: [], reason: 'Restart the service.', billable: true });
    const first = page(configuration).split('<form ')[0];
    expect(heading(first)).not.toBe(single);
    expect(first).toContain(email);
    expect(first).toContain(service);
    expect(first).toContain('us-west1');
    expect(first).toContain(report.actions[1].reason);
    expect(first).toContain('href="#action-1"');
  });

  it('reads a pre-upgrade review and keeps uncertainty visible when its saved grant cannot be matched', () => {
    // Keep this saved shape independent of the current plan writer.
    const key = 'iap_4477a63735256a3c19cebd53';
    const address = 'google_iap_web_cloud_run_service_iam_member.' + key;
    const id = 'project-setup:' + address;
    const name = 'Browser access for builder@example.org to web-a1b2c3 through Google sign-in';
    const report: PlanReport = {
      planId: 'setup-00000000-0000-4000-8000-000000000001', project: 'Garden', scope: 'Google Cloud project setup',
      target: project, cloudTarget: { provider: 'gcp', projectId: project }, approval: 'whole-plan', blocked: [], warnings: [],
      actions: [{ id, name, type: 'create', kind: 'project', provider: 'gcp', fields: [address + '.access'],
        dependsOn: [], addresses: [address], billable: false, dataBearing: false, requiresConfirm: false, verified: true,
        fieldChanges: ['Change access from resource absent to access rule added, details not reviewed.'],
        reason: 'OpenTofu will create ' + address + '.' }],
    };
    const saved = (changes = {}, provider = project) => ({
      files: {
        'provider.tf.json': { provider: { google: [{ project: provider }], 'google-beta': [{ project }] } },
        'project-setup.tf.json': { resource: { google_iap_web_cloud_run_service_iam_member: { [key]: {
          project, location: 'us-west1', cloud_run_service_name: service, role: 'roles/iap.httpsResourceAccessor',
          member: 'user:' + email, ...changes,
        } } } },
      },
      resources: { [address]: { actionId: id, kind: 'project', name } },
    });
    const original = reviewPage(report, saved()).split('<form ')[0];
    expect(original).toContain('<dd>' + email + '</dd>');
    expect(original).not.toContain(name);
    for (const input of [undefined, saved({ member: 'user:someone-else@example.org' }),
      saved({ member: 'group:' + email }), saved({ location: 'us-east1' }), saved({ cloud_run_service_name: 'other-site' }),
      saved({ role: 'roles/viewer' }), saved({ condition: {} }), saved({ project: 'other-project' }), saved({}, 'other-project')]) {
      const first = reviewPage(report, input).split('<form ')[0];
      expect(first).not.toContain('<dd>' + email + '</dd>');
      expect(first).toContain(name);
      expect(setupAccess(report, input).size).toBe(0);
      expect(first).not.toContain('someone-else@example.org');
    }
  });

  it('distinguishes losing one direct grant from deleting a project or blocking every route', () => {
    const { page } = fixture('destroy');
    const html = page({});
    const first = html.split('<form ')[0];
    const create = fixture();
    expect(heading(first)).toBeTruthy();
    expect(heading(first)).not.toBe(heading(create.page(create.configuration)));
    expect(first).toContain(email);
    expect(first).toContain(service);
    expect(first).toContain('class="single-effect removal-effect"');
    expect(html).toContain('data-type="revoke"');
    expect(html).not.toMatch(/<li [^>]*data-type="destroy"/);
  });
});
