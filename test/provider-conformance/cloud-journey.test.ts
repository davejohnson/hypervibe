import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readJourneyTargets, runJourney } from '../../scripts/provider-fixture-journey.mjs';

let directory: string;
beforeEach(() => { directory = mkdtempSync(path.join(tmpdir(), 'hv-journey-test-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function targets() {
  return Object.fromEntries(['gcp', 'aws', 'azure'].map(cloud => [cloud, {
    project: `fixture-${cloud}`, workspace: path.join(directory, cloud), dataDir: directory, marker: path.join(directory, `${cloud}.json`),
  }]));
}

function config(value = targets()) {
  const file = path.join(directory, 'targets.json');
  writeFileSync(file, JSON.stringify(value));
  return readJourneyTargets(file);
}

it('runs each exact scope once and reports a blocked, failed, and passed cloud independently', () => {
  const selected = config();
  const commit = 'a'.repeat(40);
  const resultFile = path.join(directory, 'result.json');
  const run = vi.fn(({ cloud, profile, workspace, project }) => {
    if (cloud === 'gcp') return { status: 1 };
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, 'fixture-evidence.json'), JSON.stringify({ version: 1, profile, project,
      phase: cloud === 'azure' ? 'cleaned' : 'creating',
      checks: { created: true, updated: true, noop: true, absent: cloud === 'azure', databaseClosed: true, sibling: true, logs: true, failedRelease: true, rollback: true },
      releaseCommits: { create: 'b'.repeat(40), update: 'c'.repeat(40) }, resources: [{ id: 'private-id' }],
    }));
    return { status: cloud === 'azure' ? 0 : null };
  });
  expect(runJourney({ targets: selected, mode: 'run', cleanupOnly: false, resultFile, commit, run })).toMatchObject({ hypervibeCommit: commit,
    clouds: { gcp: { status: 'blocked' }, aws: { status: 'failed', cleanupRequired: true }, azure: { status: 'passed', fixtureCommits: { create: 'b'.repeat(40), update: 'c'.repeat(40) } } },
  });
  expect(run.mock.calls.map(([target]) => [target.cloud, target.profile])).toEqual([['gcp', 'gcp-environment'], ['aws', 'aws-engine'], ['azure', 'azure-engine']]);
  expect(readFileSync(resultFile, 'utf8')).not.toContain('private-id');
  expect(() => runJourney({ targets: selected, mode: 'preview', cleanupOnly: false, resultFile, commit, run })).toThrow();
  expect(run).toHaveBeenCalledTimes(3);
});

it('keeps a preview separate from results of a previous deployment', () => {
  const selected = config();
  const target = selected[0];
  mkdirSync(target.workspace);
  writeFileSync(path.join(target.workspace, 'fixture-evidence.json'), JSON.stringify({ version: 1, profile: target.profile,
    project: target.project, phase: 'cleaned', checks: { created: true } }));
  expect(runJourney({ targets: selected, mode: 'preview', cleanupOnly: false, resultFile: path.join(directory, 'preview.json'),
    commit: 'a'.repeat(40), run: () => ({ status: 0 }),
  }).clouds.gcp).toEqual({ status: 'previewed', checks: {} });
});

it('keeps the selected provider from being overridden and rejects shared fixture directories', () => {
  const supplied = targets();
  supplied.gcp.profile = 'aws-engine';
  expect(config(supplied)[0].profile).toBe('gcp-environment');
  supplied.aws.workspace = supplied.gcp.workspace;
  expect(() => config(supplied)).toThrow('separate fixture workspace');
});
