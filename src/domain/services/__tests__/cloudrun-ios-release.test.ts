import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getManagedIosReleaseRuntime } from '../ios-release-template.service.js';
import { parse } from 'yaml';
import { buildIosReleaseWorkflow } from '../ios-release-workflow.service.js';
import { iosSpecSchema } from '../../spec/spec.schema.js';

const source = {
  environment: 'preview-google',
  branch: 'main',
  workflowFingerprints: ['a'.repeat(64)],
  resources: [{
    service: 'web',
    serviceId: 'projects/example-project/locations/us-central1/services/web-preview',
    resourceUid: 'a83bcd0a-725d-4535-92db-eec63de08712',
    imageRepository: 'us-central1-docker.pkg.dev/example-project/hypervibe/preview-google-web',
  }],
};

const ios = iosSpecSchema.parse({
  bundleId: 'com.example.app.preview',
  release: {
    services: ['web'], trigger: 'manual',
    build: { command: 'bundle exec fastlane ios build', ipaPath: 'build/App.ipa' },
    testflight: { groups: ['Beta'], usesNonExemptEncryption: false },
  },
  testflight: { groups: { Beta: {} } },
});

function generatedWorkflow() {
    const workflow = buildIosReleaseWorkflow({
      provider: 'railway', providerName: 'Railway', serverWorkflowPath: '.github/workflows/deploy-railway-preview.yml',
      target: {
        environmentName: 'preview', kind: 'custom', branch: 'main', autoDeployOnPush: false,
        serviceNames: ['web'], providerServiceIds: ['retired-web'], cloudRunIosRelease: source,
      },
      ios,
    });
    return parse(workflow!.files[0]!.content);
}

const selected = { repository: 'example/app', sha: 'b'.repeat(40), runId: '100', attempt: '2' };
const receipt = {
  version: 1, status: 'released', repository: selected.repository, environment: source.environment,
  revision: selected.sha, runId: selected.runId, runAttempt: selected.attempt,
  results: source.resources.map(({ imageRepository, ...resource }) => ({
    ...resource, status: 'released', imageUri: imageRepository + '@sha256:' + 'c'.repeat(64),
  })),
};

describe('Cloud Run release evidence for generated TestFlight workflows', () => {
  it('gates a manual iOS workflow on the applied Cloud Run release', () => {
    const definition = generatedWorkflow();
    const expected = JSON.parse(definition.jobs.eligibility.env.HYPERVIBE_EXPECTED_SERVER_RELEASE);
    expect(expected).toMatchObject({
      environment: source.environment,
      workflowPath: '.github/workflows/hypervibe-release-preview-google.yml',
      artifactName: 'hypervibe-release-preview-google',
      resources: source.resources,
    });
    expect(definition.on.workflow_run).toBeUndefined();
    expect(definition.jobs.eligibility.env.HYPERVIBE_ENVIRONMENT).toBe('preview');
  });
});

function runGate(value: typeof receipt) {
  const eligibility = generatedWorkflow().jobs.eligibility;
  const gate = eligibility.steps.find((step: { id?: string }) => step.id === 'gate');
  const directory = mkdtempSync(join(tmpdir(), 'hv-ios-cloud-run-'));
  const env = {
    ...process.env, ...eligibility.env, ...gate.env,
    GITHUB_REPOSITORY: selected.repository, HYPERVIBE_REQUESTED_SHA: selected.sha,
    HYPERVIBE_SERVER_RUN_ID: selected.runId, HYPERVIBE_SERVER_RUN_ATTEMPT: selected.attempt,
    HYPERVIBE_SERVER_EVIDENCE_PATH: join(directory, 'hypervibe-release.json'),
    GITHUB_OUTPUT: join(directory, 'output'),
  };
  try {
    writeFileSync(env.HYPERVIBE_SERVER_EVIDENCE_PATH, JSON.stringify(value));
    execFileSync('bash', ['-e', '-c', gate.run], { env, stdio: 'pipe' });
    return readFileSync(env.GITHUB_OUTPUT, 'utf8');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it('takes the commit from pinned Cloud Run evidence in the generated gate', () => {
  expect(runGate(receipt)).toBe('sha=' + selected.sha + '\n');
});

it.each([
  { runAttempt: '1' }, { runId: '101' }, { revision: 'c'.repeat(40) },
  { results: [] },
  { results: [{ ...receipt.results[0], resourceUid: 'different-resource' }] },
  { results: [{ ...receipt.results[0], imageUri: source.resources[0]!.imageRepository + ':latest' }] },
])('refuses a mismatched Cloud Run receipt before the mobile build', update => {
  expect(() => runGate({ ...receipt, ...update } as typeof receipt)).toThrow(/Cloud Run release evidence/);
});

it('records the raw Cloud Run artifact digest in the generated uploader manifest', () => {
  const env = generatedWorkflow().jobs.release.env;
  const config = {
    cloudRunEvidenceRuntime: env.HYPERVIBE_CLOUD_RUN_EVIDENCE_RUNTIME,
    expectedServerRelease: env.HYPERVIBE_EXPECTED_SERVER_RELEASE,
    serverRunId: selected.runId, serverRunAttempt: selected.attempt, releaseSha: selected.sha,
    environment: 'preview', repository: selected.repository, serverEvidenceSha256: 'd'.repeat(64),
  };
  const directory = mkdtempSync(join(tmpdir(), 'hv-ios-cloud-run-upload-'));
  try {
    writeFileSync(join(directory, 'runtime.mjs'), getManagedIosReleaseRuntime());
    const driver = join(directory, 'driver.mjs');
    writeFileSync(driver, `import { readFileSync } from 'node:fs';
      import { buildReleaseManifest } from './runtime.mjs';
      const [config, receipt] = JSON.parse(readFileSync(0, 'utf8'));
      console.log(JSON.stringify(buildReleaseManifest(config, receipt, { id: 'app' }, { id: 'build' }, 'now')));`);
    const output = execFileSync(process.execPath, [driver], { encoding: 'utf8', input: JSON.stringify([config, receipt]) });
    expect(JSON.parse(output)).toMatchObject({
      environment: 'preview', services: ['web'],
      server: { repository: selected.repository, sha: selected.sha, workflowRunId: selected.runId, evidenceSha256: 'd'.repeat(64) },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
