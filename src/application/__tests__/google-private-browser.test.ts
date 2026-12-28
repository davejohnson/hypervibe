import { expect, it } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { buildEngineInput } from '../infrastructure-engine.js';
import { buildCloudRunConfiguration } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';

const projectId = 'sample-project';
const region = 'us-west1';
function spec(web: Record<string, unknown>, provider = 'cloudrun') {
  return projectSpecSchema.safeParse({ version: 1, project: 'sample', environments: { test: {
    hosting: { provider, region, ...(provider === 'cloudrun' && { gcpProjectId: projectId }) }, services: { web, sibling: { public: false } },
  } } });
}

function desired(web: Record<string, unknown>) {
  const result = spec(web);
  if (!result.success) throw result.error;
  return buildEngineInput(result.data, 'test', { resourceNameFor: name => 'bound-' + name,
    gcpProjectId: projectId, region, runtimeServiceAccountEmail: 'app@sample-project.iam.gserviceaccount.com' });
}

it('limits Google browser access to an explicitly private Cloud Run web service', () => {
  const client = { clientId: '123-desktop.apps.googleusercontent.com', worker: 'sibling' };
  for (const worker of ['sibling', 'web', 'missing', 'constructor']) {
    expect(spec({ public: false, gcpIap: true, healthCheckPath: '/api/health', gcpIapClients: { ...client, worker } }).success).toBe(false);
  }
  for (const service of [{}, { public: true }, { public: false, workloadKind: 'worker' }]) {
    expect(spec({ ...service, gcpIap: true }).success).toBe(false);
  }
  for (const provider of ['aws', 'azure']) {
    expect(spec({ public: false, gcpIap: true }, provider).error?.issues.some(issue => issue.path.at(-1) === 'gcpIap')).toBe(true);
  }
  expect(spec({ public: false, gcpIap: true }).success).toBe(true);
});

it('retains ordinary private services, enables IAP only on the selected web service and never grants anonymous access', () => {
  const existing = buildCloudRunConfiguration(desired({ public: false }));
  expect(JSON.stringify(existing.files)).not.toContain('iap_enabled');
  const config = buildCloudRunConfiguration(desired({ public: false, gcpIap: true }));
  const before = JSON.parse(JSON.stringify(existing.files['cloudrun.tf.json']));
  const after = JSON.parse(JSON.stringify(config.files['cloudrun.tf.json']));
  expect(after.resource.google_cloud_run_v2_service.web).toEqual({
    ...before.resource.google_cloud_run_v2_service.web, iap_enabled: true,
  });
  expect(after.resource.google_cloud_run_v2_service.sibling).toEqual(before.resource.google_cloud_run_v2_service.sibling);
  expect(after.resource.google_cloud_run_v2_service_iam_member).toEqual({ web_iap: {
    name: '${google_cloud_run_v2_service.web.name}', project: projectId, location: region,
    member: 'serviceAccount:service-${data.google_project.iap.number}@gcp-sa-iap.iam.gserviceaccount.com', role: 'roles/run.invoker',
  } });
  expect(after.data.google_project.iap.project_id).toBe(projectId);
  expect(config.resources['google_cloud_run_v2_service_iam_member.web_iap']).toMatchObject({ requiresConfirm: true });
});
