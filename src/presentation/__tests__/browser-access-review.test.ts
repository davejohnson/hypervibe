import { describe, expect, it } from 'vitest';
import { browserTarget, iapMembership } from '../../adapters/providers/gcp/google-private-browser.js';
import { setupAccess, setupReport } from '../../adapters/storage/gcp-setup-report.js';
import type { PlanReport } from '../../domain/plan/plan-report.js';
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

describe('Google browser permission approvals', () => {
  it('names the decision in the heading, keeps the recipient and destination before approval and leaves the signed report alone', () => {
    const { report, page, configuration } = fixture();
    const saved = JSON.stringify(report);
    const html = page(configuration);
    const first = html.split('<form ')[0];
    expect(first).toContain('<h1>Grant browser access</h1>');
    expect(first).toContain('<dt>Google account</dt><dd>builder@example.org</dd>');
    expect(first).toContain('<dt>Service</dt><dd>web-a1b2c3</dd>');
    expect(first).toContain('garden-preview');
    expect(first).toContain('The app’s own sign-in still applies.');
    expect(first).not.toContain('permission details are incomplete');
    expect(html).toContain('name="digest" value="same-digest"');
    expect(html).toContain('data-type="grant"');
    expect(html).toContain('roles/iap.httpsResourceAccessor');
    expect(html).not.toMatch(/Add cloud resources|“Browser access for|OpenTofu will/);
    expect(JSON.stringify(report)).toBe(saved);
    const exported = renderPlanReportHtml(report);
    expect(exported).toContain('<h1>Grant browser access</h1>');
    expect(exported).toContain(email);
    expect(exported).not.toContain('Add cloud resources');
    const access = setupAccess(report, configuration);
    const published = renderPlanReportHtml({ ...report, actions: report.actions.map(action =>
      ({ ...action, setupAccess: access.get(action.id) })) });
    expect(published).toContain('<dt>Google account</dt><dd>builder@example.org</dd>');
    expect(published).not.toContain('permission details are incomplete');
  });

  it('distinguishes identically named services in different regions before approval', () => {
    for (const region of ['us-west1', 'us-east1']) {
      const { page, configuration } = fixture('create', region);
      const first = page(configuration).split('<form ')[0];
      expect(first).toContain('<dt>Region</dt><dd>' + region + '</dd>');
    }
  });

  it('keeps the account and site beside the grant on a mixed plan', () => {
    const { report, page, configuration } = fixture();
    report.actions.push({ ...report.actions[0], id: 'service:web', kind: 'service', name: 'web',
      type: 'update', fields: [], fieldChanges: [], addresses: [], reason: 'Restart the service.', billable: true });
    const first = page(configuration).split('<form ')[0];
    expect(first).not.toContain('<h1>Grant browser access</h1>');
    expect(first).toContain(email);
    expect(first).toContain(service);
    expect(first).toContain('us-west1');
    expect(first).toContain('Restart the service.');
    expect(first).toContain('charges');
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
    expect(original).toContain('<h1>Grant browser access</h1>');
    expect(original).toContain('<dt>Google account</dt><dd>builder@example.org</dd>');
    for (const input of [undefined, saved({ member: 'user:someone-else@example.org' }),
      saved({ member: 'group:' + email }), saved({ location: 'us-east1' }), saved({ cloud_run_service_name: 'other-site' }),
      saved({ role: 'roles/viewer' }), saved({ condition: {} }), saved({ project: 'other-project' }), saved({}, 'other-project')]) {
      const first = reviewPage(report, input).split('<form ')[0];
      expect(first).not.toContain('<dt>Google account</dt>');
      expect(first).toContain('The permission details are incomplete.');
      expect(first).not.toContain('someone-else@example.org');
    }
  });

  it('distinguishes losing one direct grant from deleting a project or blocking every route', () => {
    const { page } = fixture('destroy');
    const html = page({});
    const first = html.split('<form ')[0];
    expect(first).toContain('<h1>Remove browser access</h1>');
    expect(first).toContain(email);
    expect(first).toContain(service);
    expect(first).toContain('Other permissions');
    expect(html).toContain('data-type="revoke"');
    expect(html).not.toContain('Remove resources from');
  });
});
