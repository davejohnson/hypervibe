import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const profiles = { gcp: 'gcp-environment', aws: 'aws-engine', azure: 'azure-engine' };
const requiredChecks = ['created', 'updated', 'noop', 'absent', 'databaseClosed', 'sibling', 'logs', 'failedRelease', 'rollback'];

export function readJourneyTargets(file) {
  if (!file || !path.isAbsolute(file)) throw new Error('Set HYPERVIBE_LIVE_TARGETS to the absolute path of a dedicated fixture target file.');
  const targets = JSON.parse(readFileSync(file, 'utf8'));
  if (!targets || Object.keys(targets).length !== Object.keys(profiles).length) throw new Error('The target file must name gcp, aws, and azure.');
  const directories = new Set();
  return Object.entries(profiles).map(([cloud, profile]) => {
    const target = targets[cloud];
    if (!target || typeof target.project !== 'string' || !target.project.trim()
      || ![target.workspace, target.dataDir, target.marker].every(value => typeof value === 'string' && path.isAbsolute(value))
      || target.region !== undefined && (typeof target.region !== 'string' || !target.region.trim())) {
      throw new Error(`Set the ${cloud} project and absolute workspace, dataDir, and marker paths.`);
    }
    const workspace = path.resolve(target.workspace);
    if (directories.has(workspace)) throw new Error('Each cloud needs a separate fixture workspace.');
    directories.add(workspace);
    return { cloud, profile, workspace, project: target.project, dataDir: target.dataDir, marker: target.marker, region: target.region, approvedPlanId: target.approvedPlanId };
  });
}

export function runJourney({ targets, mode, cleanupOnly, resultFile, commit, sourceDirty = false, run }) {
  if (!path.isAbsolute(resultFile ?? '')) throw new Error('Set HYPERVIBE_LIVE_RESULT to an absolute report path.');
  const report = { version: 1, hypervibeCommit: commit, sourceDirty, mode: cleanupOnly ? 'cleanup' : mode, clouds: {} };
  const save = () => writeFileSync(resultFile, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  // Reserve a new output file before any run. Previous evidence is never replaced by another invocation.
  writeFileSync(resultFile, '', { flag: 'wx', mode: 0o600 });
  for (const { cloud } of targets) report.clouds[cloud] = { status: 'not-run' };
  save();
  for (const target of targets) {
    const { cloud, profile, workspace, project } = target;
    report.clouds[cloud] = { status: 'running' };
    save();
    const result = run(target);
    const evidence = readEvidence(workspace, profile, project);
    const checks = mode === 'preview' && !cleanupOnly ? {} : Object.fromEntries(
      Object.entries(evidence?.checks ?? {}).filter(([key, value]) => (requiredChecks.includes(key) || ['webCommand', 'cache'].includes(key)) && typeof value === 'boolean'));
    const releaseCommits = Object.fromEntries(Object.entries(evidence?.releaseCommits ?? {}).filter(([key, value]) =>
      ['create', 'update'].includes(key) && typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)));
    let outcome = 'failed';
    if (result.status !== 0) {
      if (!evidence || evidence.phase === 'prepared') outcome = 'blocked';
    } else if (cleanupOnly) {
      if (evidence?.phase === 'cleaned' && checks.absent) outcome = 'cleaned';
    } else if (mode === 'preview') {
      outcome = 'previewed';
    } else if (evidence?.phase === 'cleaned' && requiredChecks.every(key => checks[key] === true) && (cloud !== 'gcp' || checks.cache)) {
      outcome = 'passed';
    }
    report.clouds[cloud] = { status: outcome, checks,
      ...((mode !== 'preview' || cleanupOnly) && Object.keys(releaseCommits).length && { fixtureCommits: releaseCommits }),
      ...(['creating', 'running', 'updating', 'cleaning', 'cleanup-required'].includes(evidence?.phase) && { cleanupRequired: true }),
      ...(['creating', 'running', 'updating'].includes(evidence?.failedPhase) && { failedPhase: evidence.failedPhase }) };
    save();
  }
  return report;
}

function readEvidence(workspace, profile, project) {
  try {
    const journal = JSON.parse(readFileSync(path.join(workspace, 'fixture-evidence.json'), 'utf8'));
    return journal.version === 1 && journal.profile === profile && journal.project === project ? journal : undefined;
  } catch { return undefined; }
}
