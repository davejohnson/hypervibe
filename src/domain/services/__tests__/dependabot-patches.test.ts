import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { compileManagedGitHubFiles } from '../github-infrastructure.service.js';
import { githubSpecSchema } from '../../spec/spec.schema.js';

const files = compileManagedGitHubFiles(githubSpecSchema.parse({ dependencies: {
  autoMergePatches: true, majorVersionUpdates: false, versionUpdates: [{ ecosystem: 'npm' }],
} }));
const workflow = parse(files.find(f => f.path.endsWith('dependabot-patches.yml'))!.content);
const sha = 'a'.repeat(40);
const bot = { login: 'dependabot[bot]', id: 49699333 };

function fixture() {
  return {
    'api repos/owner/app': { id: 22, allow_squash_merge: true },
    'api --paginate --slurp --method GET repos/owner/app/pulls -f state=open -f base=main -F per_page=100': [[{ number: 3, user: bot }]],
    'api repos/owner/app/pulls/3': { state: 'open', draft: false, commits: 1, user: bot, head: { repo: { id: 22 }, sha, ref: 'dependabot/dep' }, base: { ref: 'main' } },
    'api repos/owner/app/pulls/3/commits': [{ sha, author: bot, committer: { id: 19864447, login: 'web-flow' }, commit: { verification: { verified: true },
      message: 'Bump package\n\n---\nupdated-dependencies:\n- dependency-name: dep\n  update-type: version-update:semver-patch\n...\n' } }],
    'api --method GET repos/owner/app/activity -H X-GitHub-Api-Version: 2026-03-10 -f ref=refs/heads/dependabot/dep -f direction=desc -F per_page=1': [
      { ref: 'refs/heads/dependabot/dep', after: sha, actor: bot, activity_type: 'push' }],
    'pr view 3 --json mergeStateStatus,headRefOid,baseRefName,reviewDecision': {
      mergeStateStatus: 'CLEAN', headRefOid: sha, baseRefName: 'main', reviewDecision: '',
    },
    'pr checks 3 --required --json state': [{ state: 'SUCCESS' }],
    [`api --method PUT repos/owner/app/pulls/3/merge -f sha=${sha} -f merge_method=squash`]: { merged: true },
  };
}

function run(responses: Record<string, unknown>) {
  // Run exactly what GitHub Actions executes. Unexpected CLI arguments or mutations fail.
  const stub = `require 'json'; require 'open3'
    def Open3.capture2(executable, *args)
      raise 'unexpected executable' unless executable == 'gh'
      puts args.join(' ')
      [JSON.generate(JSON.parse(ENV.fetch('RESPONSES')).fetch(args.join(' '))), Struct.new(:success?).new(true)]
    end\n`;
  const result = spawnSync('ruby', ['-e', stub + workflow.jobs.merge.steps[0].run], {
    env: { ...process.env, GH_REPO: 'owner/app', BASE_BRANCH: 'main', RESPONSES: JSON.stringify(responses) }, encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe('published Dependabot patch workflow', () => {
  it('merges only the verified head using an allowed method after the default branch requirements pass', () => {
    expect(workflow.on).toEqual({ schedule: [{ cron: '43 7 * * *' }], workflow_dispatch: null });
    expect(workflow.jobs.merge.steps).toHaveLength(1);
    expect(workflow.jobs.merge.if).toContain('github.event.repository.default_branch');
    expect(run(fixture())).toContain(`sha=${sha} -f merge_method=squash`);
    expect(parse(files.find(file => file.path.endsWith('dependabot.yml'))!.content).updates[0].ignore[0]['update-types'])
      .toEqual(['version-update:semver-major']);
  });

  it('honors merge-commit-only repositories', () => {
    const responses = { ...fixture(), 'api repos/owner/app': { id: 22, allow_merge_commit: true },
      [`api --method PUT repos/owner/app/pulls/3/merge -f sha=${sha} -f merge_method=merge`]: { merged: true } };
    expect(run(responses)).toContain('merge_method=merge');
  });

  it.each(['unsigned', 'human commit', 'maintainer signer', 'human push', 'fork', 'extra commit', 'major', 'mixed', 'missing metadata', 'review required',
    'stale head', 'no required checks', 'skipped check', 'failing check'])('leaves %s for review', reason => {
    const responses = fixture();
    const pr = responses['api repos/owner/app/pulls/3'];
    const [commit] = responses['api repos/owner/app/pulls/3/commits'];
    const view = responses['pr view 3 --json mergeStateStatus,headRefOid,baseRefName,reviewDecision'];
    const checks = responses['pr checks 3 --required --json state'];
    if (reason === 'unsigned') commit.commit.verification.verified = false;
    if (reason === 'human commit') commit.author = { login: 'user', id: 10 };
    if (reason === 'maintainer signer') commit.committer = { login: 'maintainer', id: 11 };
    if (reason === 'human push') {
      responses['api --method GET repos/owner/app/activity -H X-GitHub-Api-Version: 2026-03-10 -f ref=refs/heads/dependabot/dep -f direction=desc -F per_page=1'][0].actor = { login: 'maintainer', id: 11 };
    }
    if (reason === 'fork') pr.head.repo.id++;
    if (reason === 'extra commit') pr.commits++;
    if (reason === 'major') commit.commit.message = commit.commit.message.replace('semver-patch', 'semver-major');
    if (reason === 'mixed') commit.commit.message = commit.commit.message.replace('...', '- update-type: version-update:semver-minor\n...');
    if (reason === 'missing metadata') commit.commit.message = 'Patch bump in the title';
    if (reason === 'review required') view.reviewDecision = 'REVIEW_REQUIRED';
    if (reason === 'stale head') view.headRefOid = 'b'.repeat(40);
    if (reason === 'no required checks') checks.length = 0;
    if (reason === 'skipped check') checks[0].state = 'SKIPPED';
    if (reason === 'failing check') checks[0].state = 'FAILURE';
    expect(run(responses)).not.toContain('--method PUT');
  });
});
