// Exercise the shipping plan recorder, browser catalog and approval journal offline.
import './offline.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initializeDatabase, SqliteAdapter } from '../../.build/runtime-source/adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../.build/runtime-source/adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../.build/runtime-source/adapters/db/repositories/environment.repository.js';
import { ProjectSpecRepository } from '../../.build/runtime-source/adapters/db/repositories/spec.repository.js';
import { RunRepository } from '../../.build/runtime-source/adapters/db/repositories/run.repository.js';
import { translateEnginePlan } from '../../.build/runtime-source/adapters/engine/opentofu/plan-mapping.js';
import { OPENTOFU_VERSION } from '../../.build/runtime-source/adapters/engine/opentofu/versions.js';
import { configurationDigest, fileDigest, engineStatePaths, ensureEngineStateDirectories } from '../../.build/runtime-source/adapters/engine/opentofu/workspace.js';
import { gcpEngineBackend } from '../../.build/runtime-source/adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { gcpEnvironmentBindingConflict } from '../../.build/runtime-source/domain/services/gcp-environment-target.js';
import { LocalReviewCatalog } from '../../.build/runtime-source/adapters/storage/local-review-catalog.js';
import { browserApprovedRunActions } from '../../.build/runtime-source/application/browser-approved-run.js';
import { recordEnginePlan } from '../../.build/runtime-source/application/engine-shared.js';

const input = JSON.parse(readFileSync(0, 'utf8'));
const { parsed, resources } = JSON.parse(readFileSync(new URL('../../src/adapters/engine/opentofu/__tests__/fixtures/cloud-run-plan.json', import.meta.url), 'utf8'));
const gcpProjectId = input.variant === 'different-project' ? 'other-project' : 'synthetic-project';
const region = 'us-central1';
const services = Object.entries({
  default: {}, minimum: { minInstances: 2 }, maximum: { maxInstances: 5 }, capped: { maxInstances: 5 },
  reset: { observedMinInstances: 2 }, port: { port: 9090 }, invoker: { public: true },
}).map(([name, settings]) => ({
  logicalName: name, resourceName: name, workload: 'web', public: false, ...settings,
  initialImage: `us-docker.pkg.dev/${gcpProjectId}/app/web@sha256:` + 'a'.repeat(64),
  runtimeServiceAccountEmail: `runtime@${gcpProjectId}.iam.gserviceaccount.com`,
}));
const configuration = gcpEngineBackend.buildConfiguration({ projectId: gcpProjectId, region, services });
assert.deepEqual(configuration.resources, resources);
const expected = structuredClone(configuration);

try {
  initializeDatabase();
  const projectId = new ProjectRepository().create({ name: 'test-app' }).id;
  const environmentName = 'staging';
  const serviceIds = Object.fromEntries(services.map(s => [s.logicalName, s.resourceName]));
  const platformBindings = {
    provider: 'cloudrun', projectId: gcpProjectId, environmentId: region, region, engine: { kind: 'opentofu' },
    services: Object.fromEntries(services.map(s => [s.logicalName, { serviceId: s.resourceName }])),
  };
  assert.equal(gcpEnvironmentBindingConflict(platformBindings, gcpProjectId, region), undefined);
  const environmentId = new EnvironmentRepository().importRecorded({ projectId, name: environmentName, platformBindings }).id;
  new ProjectSpecRepository().insert(projectId, 1, { environments: { staging: { hosting: { provider: 'cloudrun', region } } } });
  const state = { provider: 'gcp', projectId, environmentId, partition: 'environment' };
  const paths = engineStatePaths(state);
  ensureEngineStateDirectories(paths);
  const planId = randomUUID();
  const file = join(paths.plans, planId + '.tfplan');
  const config = join(paths.plans, planId + '.config.json');
  // The native test supplies the matching binary from the pinned provider run.
  const bytes = input.binaryPlan ? readFileSync(input.binaryPlan) : JSON.stringify(parsed);
  writeFileSync(file, bytes, { mode: 0o600 });
  writeFileSync(config, JSON.stringify(configuration), { mode: 0o600 });
  const google = gcpEngineBackend.providerRequirements.google;
  const segment = {
    id: 'opentofu:' + planId, engine: 'opentofu', planDigest: fileDigest(file),
    configurationDigest: configurationDigest(configuration), engineVersion: OPENTOFU_VERSION,
    providerVersions: { [google.source]: google.version },
  };
  const { actions, blockers } = translateEnginePlan({ provider: 'gcp', environmentState: true, parsed, configuration, segment });
  assert.deepEqual(blockers, []);
  const port = actions.find(a => a.id === 'service:port');
  const address = 'google_cloud_run_v2_service.port';
  if (input.variant === 'operation') port.metadata.engineSegment.operations[address] = 'delete';
  if (input.variant === 'provider') port.metadata.engineSegment.providerVersions = { [google.source]: '0.0.1' };
  if (input.variant === 'omitted') actions.splice(actions.indexOf(port), 1);
  if (input.variant === 'cost') {
    const minimum = actions.find(a => a.id === 'service:minimum');
    delete minimum.billable;
    delete minimum.requiresConfirm;
  }
  const observedGenerations = Object.fromEntries(services.map(s => [s.logicalName, '1']));
  const engine = { planId, state, gcpProjectId, region, observedGenerations, domainClaims: {}, cancelledDomainProofs: {} };
  const run = recordEnginePlan({ projectId, environmentId, environmentName, specRevision: 1, actions, warnings: [], engine });
  const catalog = new LocalReviewCatalog();
  const item = catalog.get(run.planRunId);
  assert.equal(item.status, 'Awaiting approval');
  catalog.approve(run.planRunId, item.approval.digest);
  if (input.variant === 'mapping') {
    configuration.resources[address].costAttributes = ['template'];
    writeFileSync(config, JSON.stringify(configuration));
    assert.equal(configurationDigest(configuration), segment.configurationDigest);
  }
  const confirmed = browserApprovedRunActions(new RunRepository().findById(run.planRunId), projectId);
  assert.deepEqual(confirmed, run.confirmActions);
  process.stdout.write(JSON.stringify({
    ProjectID: projectId, EnvironmentID: environmentId, PlanID: run.planRunId, EnginePlanID: planId,
    GCPProjectID: gcpProjectId, Region: region, Generations: observedGenerations, Configuration: expected, SpecRevision: 1,
    ServiceIDs: serviceIds,
  }));
} finally {
  SqliteAdapter.resetInstance();
}
