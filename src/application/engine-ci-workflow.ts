import { requiresPublishedSource } from '../domain/spec/production-environment.js';
import fs from 'node:fs';
import { newerVersion, readRepoBindingsFile } from '../domain/spec/repo-bindings-file.js';
import { wroteReleaseWorkflow } from '../domain/spec/release-workflow-record.js';
import YAML from 'yaml';
import { engineCiDeploysPush, parseEngineCiBinding } from '../domain/spec/engine-ci-binding.js';
import { releaseWorkflowPath, writeReleaseWorkflow } from './infrastructure-engine-ci.js';
import { HYPERVIBE_VERSION } from '../version.js';

/** Data travels through environment variables, never through generated shell program text. */
export function renderEngineCiWorkflow(value: unknown, version = HYPERVIBE_VERSION): string {
  return renderPinnedRunner(value, version, true);
}

export function engineRunnerVersion(workflow: string): string | undefined {
  return /@hypervibe\/hypervibe@(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/.exec(workflow)?.[1];
}

export function runnerNeedsLegacyHash(version: string): boolean {
  return newerVersion('0.1.54', version);
}

// Raise this floor when an older runner cannot read the current project or safely release it.
// 0.1.53 rejects current service fields even in a sibling environment.
const OLDEST_COMPATIBLE_RUNNER = '0.1.54';

// Keep only known, recorded wrappers in this release line. A receipt alone cannot
// establish current branch policy, production source checks or executable bytes.
export function retainedEngineWorkflow(repositoryRoot: string, value: unknown, platformBindings: Record<string, unknown>) {
  const binding = parseEngineCiBinding(value);
  const path = releaseWorkflowPath(repositoryRoot, binding.environmentName);
  if (!fs.existsSync(path)) return;
  const content = fs.readFileSync(path, 'utf8');
  const runnerVersion = engineRunnerVersion(content);
  if (!runnerVersion || !/^0\.1\.(0|[1-9]\d*)$/.test(runnerVersion)
    || !/^0\.1\.\d+$/.test(HYPERVIBE_VERSION)
    || newerVersion(OLDEST_COMPATIBLE_RUNNER, runnerVersion) || newerVersion(runnerVersion, HYPERVIBE_VERSION)
    || !wroteReleaseWorkflow(platformBindings, content) || content !== renderEngineCiWorkflow(binding, runnerVersion)) return;
  const minimum = readRepoBindingsFile(undefined, repositoryRoot)?.document.hypervibe?.oldestReader;
  if (minimum && newerVersion(minimum, runnerVersion)) return;
  return { path, changed: false, branch: binding.branch, runnerVersion };
}

/** The original production wrapper invoked the same pinned runner without an Actions read token. */
export function isEngineCiReceiptProducer(value: unknown, workflow: string): boolean {
  const version = engineRunnerVersion(workflow);
  if (!version) return false;
  const binding = parseEngineCiBinding(value);
  return workflow === renderEngineCiWorkflow(binding, version)
    || binding.production === undefined && workflow === renderPinnedRunner(binding, version, false);
}

function renderPinnedRunner(value: unknown, version: string, provideSourceToken: boolean): string {
  const binding = parseEngineCiBinding(value);
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw new Error('CI needs a fixed Hypervibe package version.');
  const workflow = {
    name: `Hypervibe release (${binding.environmentName})`,
    on: { ...(engineCiDeploysPush(binding) && { push: { branches: [binding.branch] } }), workflow_dispatch: {} },
    permissions: { contents: 'read', 'id-token': 'write' },
    concurrency: { group: `hypervibe-release-${binding.environmentName}`, 'cancel-in-progress': false },
    jobs: { release: {
      if: `github.repository == '${binding.repository}' && github.ref == 'refs/heads/${binding.branch}' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')`,
      'runs-on': 'ubuntu-latest', 'timeout-minutes': 45,
      env: { HYPERVIBE_CI_ENVIRONMENT: binding.environmentName, HYPERVIBE_CI_RECEIPT_PATH: '${{ runner.temp }}/hypervibe-release.json' },
      steps: [
        { uses: 'actions/checkout@v7', with: { 'persist-credentials': false } },
        { uses: 'actions/setup-node@v6', with: { 'node-version': '22' } },
        { name: 'Install the pinned Hypervibe release runner', run: `npm install --prefix "$RUNNER_TEMP/hypervibe-ci" --no-audit --no-fund @hypervibe/hypervibe@${version}` },
        { name: 'Release the applied environment', ...(provideSourceToken && requiresPublishedSource(binding.production)
          ? {env: {GITHUB_TOKEN: '${{ github.token }}'}} : {}), run: 'node --input-type=module -e \'const {pathToFileURL}=await import("node:url"); const m=await import(pathToFileURL(process.env.RUNNER_TEMP+"/hypervibe-ci/node_modules/@hypervibe/hypervibe/dist/ci/engine-release.js").href); await m.runEngineCiReleaseFromProcess();\'' },
        { name: 'Save release evidence', if: 'always()', uses: 'actions/upload-artifact@v7', with: { name: `hypervibe-release-${binding.environmentName}`, path: '${{ runner.temp }}/hypervibe-release.json', 'if-no-files-found': 'warn', 'retention-days': 14 } },
      ],
    } },
  };
  return '# Managed by Hypervibe. Native resources must already exist in the applied binding.\n' + YAML.stringify(workflow);
}

export function writeEngineCiWorkflow(repositoryRoot: string, value: unknown) {
  const binding = parseEngineCiBinding(value);
  return { ...writeReleaseWorkflow(repositoryRoot, binding.environmentName, renderEngineCiWorkflow(binding)), branch: binding.branch, runnerVersion: HYPERVIBE_VERSION };
}
