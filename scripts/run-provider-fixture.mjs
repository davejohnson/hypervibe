import { execFileSync, spawnSync } from 'node:child_process';
import { readJourneyTargets, runJourney } from './provider-fixture-journey.mjs';

// Explicit opt-in only. Ordinary/scheduled CI does not select or fund these jobs.
const profiles = {
  'gcp-engine': { file: 'provider-lifecycle.live.test.ts', selector: 'HYPERVIBE_LIVE_PROFILE' },
  'gcp-environment': { file: 'engine-environment.live.test.ts', selector: 'HYPERVIBE_LIVE_ENGINE_ENVIRONMENT' },
  'aws-engine': { file: 'engine-environment.live.test.ts', selector: 'HYPERVIBE_LIVE_ENGINE_ENVIRONMENT' },
  'azure-engine': { file: 'engine-environment.live.test.ts', selector: 'HYPERVIBE_LIVE_ENGINE_ENVIRONMENT' },
  'gcp-collaboration': { file: 'collaboration-engine.live.test.ts', selector: 'HYPERVIBE_LIVE_COLLABORATION' },
  'aws-collaboration': { file: 'collaboration-engine.live.test.ts', selector: 'HYPERVIBE_LIVE_COLLABORATION' },
  'azure-collaboration': { file: 'collaboration-engine.live.test.ts', selector: 'HYPERVIBE_LIVE_COLLABORATION' },
  'verify-existing': { file: 'engine-environment.live.test.ts', selector: 'HYPERVIBE_LIVE_ENGINE_ENVIRONMENT' },
  railway: { file: 'provider-managed-workflow.live.test.ts', selector: 'HYPERVIBE_LIVE_MANAGED_HOSTING' },
};
const id = process.env.HYPERVIBE_LIVE_PROFILE?.trim();
const profile = id && profiles[id];
if (id === 'cloud-journey') {
  try {
    const mode = process.env.HYPERVIBE_LIVE_MODE ?? 'preview';
    const cleanupOnly = process.env.HYPERVIBE_LIVE_CLEANUP_ONLY === '1';
    if (!['preview', 'run'].includes(mode)) throw new Error('HYPERVIBE_LIVE_MODE must be preview or run.');
    if (!cleanupOnly && mode === 'run' && process.env.HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE !== '1') {
      throw new Error('Approve the disposable lifecycle on the three exact targets before running it.');
    }
    const targets = readJourneyTargets(process.env.HYPERVIBE_LIVE_TARGETS);
    if (!cleanupOnly && mode === 'run' && targets.some(target => typeof target.approvedPlanId !== 'string' || !target.approvedPlanId.trim())) {
      throw new Error('Record each reviewed plan ID in the target file as approvedPlanId before running the lifecycle.');
    }
    const sourceDirty = Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim());
    const result = runJourney({
      targets, mode, cleanupOnly,
      resultFile: process.env.HYPERVIBE_LIVE_RESULT,
      sourceDirty, commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      run: ({ profile, project, workspace, dataDir, marker, region, approvedPlanId }) => spawnSync(process.execPath,
        ['node_modules/vitest/vitest.mjs', 'run', 'test/provider-conformance/engine-environment.live.test.ts'], {
          env: { ...process.env, HYPERVIBE_LIVE_ENGINE_ENVIRONMENT: profile, HYPERVIBE_LIVE_PROJECT: project,
            HYPERVIBE_LIVE_FIXTURE_DIR: workspace, HYPERVIBE_LIVE_DATA_DIR: dataDir, HYPERVIBE_LIVE_FIXTURE_MARKER: marker,
            HYPERVIBE_LIVE_REGION: region ?? '', HYPERVIBE_LIVE_APPROVED_PLAN: approvedPlanId ?? '', HYPERVIBE_LIVE_FAILED_RELEASE: '1', HYPERVIBE_LIVE_ROLLBACK: '1' },
          stdio: 'inherit',
        }),
    });
    process.exitCode = Object.values(result.clouds).some(({ status }) => status === 'failed' || status === 'blocked') ? 1 : 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
} else if (!profile) {
  process.stderr.write('Select HYPERVIBE_LIVE_PROFILE=cloud-journey, gcp-engine, gcp-environment, aws-engine, azure-engine, gcp-collaboration, aws-collaboration, azure-collaboration, verify-existing or railway. Cloud SQL recovery has no live profile; it cannot count as a pass.\n');
  process.exitCode = 1;
} else {
  const env = { ...process.env, [profile.selector]: id };
  const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', `test/provider-conformance/${profile.file}`,
    ...(id === 'verify-existing' ? ['--reporter=default'] : [])], { env, stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
