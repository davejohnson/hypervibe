import { describe, expect, it } from 'vitest';
import { makePlanReport } from '../../domain/plan/plan-report.js';
import { CI_ROLLBACK_NOTE } from '../../domain/plan/plan-notes.js';
import { reviewGitHubFile } from '../../domain/services/github-file-review.js';
import { PINNED_ACTIONS } from '../../domain/services/pinned-actions.js';
import { reviewDetail } from '../local-review.js';
import { renderPlanReportHtml } from '../plan-report-html.js';

const prId = 'repo:github-infrastructure-pr';
const repo = 'example/care';
const workflow = (step: string) => `name: Example\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - ${step}\n`;
const oldAction = workflow('uses: openai/codex-action@v1');
const newAction = workflow(`uses: ${PINNED_ACTIONS.codex}`);
const runner = (version: string) => workflow(`run: npm install --prefix "$RUNNER_TEMP/hypervibe-environment-task" --omit=dev --no-audit --no-fund @hypervibe/hypervibe@${version}`);
const publication = {
  id: prId, type: 'update', resource: { kind: 'repo', provider: 'github', name: repo },
  reason: 'GitHub infrastructure needs a reviewable repository change',
  diff: [
    reviewGitHubFile('.github/workflows/hypervibe-fix-nightly-claude.yml', oldAction, newAction),
    reviewGitHubFile('.github/workflows/hypervibe-fix-staging-deploy.yml', oldAction, newAction),
    reviewGitHubFile('.github/workflows/hypervibe-staging-tester-setup.yml', runner('0.1.35'), runner('0.1.52')),
  ],
  metadata: { operation: 'githubInfrastructurePullRequest', desiredFiles: [{ content: 'private-workflow-command' }] },
};
const secret = (name: string, type: string, dependsOn: string[]) => ({
  id: `secret:github:repository:${name}`, type, resource: { kind: 'secret', provider: 'github', name },
  metadata: { operation: 'githubDelegatedSecretSync', targetScope: 'repository' }, dependsOn,
});

function pages(actions: unknown[], scope: string, warnings: string[] = []) {
  const report = makePlanReport({ planId: 'saved-plan', project: 'care', environment: 'repository', scope, actions, warnings });
  const local = reviewDetail({ id: report.planId, kind: 'plan', title: 'Repository plan', project: 'care', report,
    details: [], aliases: [], status: 'Awaiting approval', approval: { digest: 'a'.repeat(64) } },
  '/v/local/', '/v/local/r/saved-plan', [], 'test-csrf');
  return { local, standalone: renderPlanReportHtml(report) };
}

const text = (html: string) => html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

describe('reviewing a workflow pull request', () => {
  it('calls out workflow secret access alongside an action version change', () => {
    const reusable = '  reuse:\n    uses: example/shared/.github/workflows/check.yml@main\n';
    const diff = [reviewGitHubFile('.github/workflows/check.yml', oldAction + reusable, newAction + reusable + '    secrets: inherit\n')];
    for (const html of Object.values(pages([{ ...publication, diff }], 'repository'))) {
      const summary = text(html.split('aria-label="Proposed repository changes"')[1]!.split('<details>')[0]!);
      expect(summary).toMatch(/secrets.{0,45}workflows/);
      expect(summary).toContain('pin workflow dependencies');
    }
  });

  it('names the destination repository before the file details even when every file is new', () => {
    const change = { ...publication, diff: [reviewGitHubFile('.github/workflows/new.yml', null, newAction)] };
    for (const actions of [[change], [change, secret('MAIL_KEY', 'update', [prId])]]) {
      for (const html of Object.values(pages(actions, 'full'))) {
        expect(text(html.split('<details>')[0]!)).toContain(repo);
      }
    }
  });

  it.each([true, false])('describes startup migrations when restarting is %s', restart => {
    const action = { id: 'service:web:rollback', type: 'update', resource: { kind: 'service', provider: 'railway', name: 'web' },
      reason: restart ? 'Redeploy the verified current release.' : 'Roll back to a verified release.' };
    for (const html of Object.values(pages([action], 'full', [CI_ROLLBACK_NOTE]))) {
      const caution = text(html).split('Check before you approve')[1];
      expect(caution).toContain(restart ? 'restart' : 'earlier');
      expect(caution).toMatch(/may run (?:database )?migrations/);
    }
  });

  it('shows the concrete edits and the dependent secret before approval and in the exported report', () => {
    const { local, standalone } = pages([publication, secret('OPENAI_API_KEY', 'update', [prId]),
      secret('UNCHANGED_TOKEN', 'noop', [prId]), secret('OTHER_KEY', 'update', [])], 'full');
    expect(local).toContain('id="approval"');
    for (const html of [local.slice(0, local.indexOf('id="approval"')), standalone]) {
      const visible = text(html);
      expect(visible).toMatch(/pull request/i);
      expect(visible).toContain('.github/workflows/hypervibe-fix-nightly-claude.yml');
      expect(visible).toContain('.github/workflows/hypervibe-fix-staging-deploy.yml');
      expect(visible).toMatch(/openai\/codex-action|OpenAI action/i);
      expect(visible).toMatch(/0\.1\.35.{1,30}0\.1\.52/);
      expect(visible).toMatch(/merge.{0,110}OPENAI_API_KEY|OPENAI_API_KEY.{0,110}merge/i);
      expect(visible).not.toMatch(/GitHub infrastructure needs a reviewable repository change|private-workflow-command/);
    }
    const beforeApproval = text(local.slice(0, local.indexOf('id="approval"')));
    expect(beforeApproval).toContain('OTHER_KEY');
    expect(beforeApproval).not.toContain('UNCHANGED_TOKEN');
    const pullRequest = text(local.split('aria-label="Proposed repository changes"')[1]!.split('</section>')[0]!);
    expect(pullRequest).toContain('OPENAI_API_KEY');
    expect(pullRequest).not.toMatch(/UNCHANGED_TOKEN|OTHER_KEY/);
    expect(local).toContain('>Approve all 3 actions</button>');
    expect(local).not.toContain('Running the proposed automation can incur charges.');
  });

  it('describes secret writes conditionally in a workflow-only plan', () => {
    const { local, standalone } = pages([{ ...publication, billable: true }, secret('UNCHANGED_TOKEN', 'noop', [])], 'repository');
    const beforeApproval = text(local.slice(0, local.indexOf('id="approval"')));
    expect(beforeApproval).toMatch(/if .{0,90}secret.{0,100}merge|if .{0,90}merge.{0,100}secret/i);
    expect(beforeApproval).not.toContain('OPENAI_API_KEY');
    expect(beforeApproval).toContain('Running the proposed automation can incur charges.');
    expect(local).toContain('>Approve pull request plan</button>');
    expect(text(standalone)).toContain('One pull request covers 3 workflow files.');
  });

  it('describes unverified repository changes as a proposal', () => {
    const { standalone } = pages([{ ...publication, verified: false }], 'repository');
    expect(text(standalone)).toContain('The pull request will pin workflow dependencies');
  });

  it('explains a comments-only workflow change without a caution', () => {
    const file = '.github/workflows/tests.yml';
    const diff = [reviewGitHubFile(file, oldAction, oldAction + '# Explain the test step.\n')];
    const { local, standalone } = pages([{...publication, diff}], 'repository');
    for (const html of [local, standalone]) {
      expect(text(html)).toContain('Only comments or formatting will change. The workflow will run exactly as it does today.');
      expect(html).not.toContain('class="notice warning"');
    }
  });

  it('keeps the decision short and opens current repository files separately from the approval', () => {
    const file = '.github/workflows/hypervibe-deploy.yml';
    const created = '.github/workflows/new.yml';
    const action = {...publication, diff: [reviewGitHubFile(file, oldAction, newAction), reviewGitHubFile(created, null, newAction)]};
    const warnings = [`Publication requires ownership of ${file}. Review the existing file before adopting it into the managed repository manifest.`];
    const { local, standalone } = pages([action], 'repository', warnings);
    for (const html of [local, standalone]) {
      const section = html.split('aria-label="Proposed repository changes"')[1]!.split('</section>')[0]!;
      expect(section.split('<details>')[0]).toContain('pin workflow dependencies to specific versions and add 1 file');
      expect(section.split('<details>')[0]).not.toMatch(/\.github\/|revision [0-9a-f]|<li>/);
      expect(section).toContain('<details><summary>Review 2 files</summary>');
      expect(section).toContain(`href="https://github.com/example/care/blob/HEAD/${file}" target="_blank" rel="noopener noreferrer"`);
      expect(section).not.toContain('/blob/HEAD/' + created);
      expect(section).toContain('New file');
      expect(text(html)).toContain('Hypervibe doesn’t manage');
      expect(text(html)).not.toMatch(/ask your agent|custom changes will be preserved/i);
      expect(html).not.toContain('adopting it into the managed repository manifest');
    }
    expect(local).not.toContain('class="review-columns"');
    const invalid = pages([{ ...action, resource: {...action.resource, name: '../other'} }], 'repository', warnings);
    expect(invalid.local).not.toContain('href="https://github.com/');
  });

  it('gives a decision for known warnings and keeps unfamiliar warnings visible with a next step', () => {
    const saved = 'Something unexpected was reported about access.';
    const { local } = pages([publication], 'repository', [
      'Observation was partial; some diffs may be incomplete.', saved,
    ]);
    const before = text(local.slice(0, local.indexOf('id="approval"')));
    expect(before).toContain('Some changes may be missing');
    expect(before).toContain(saved);
    expect(before).not.toMatch(/ask your agent|if you are unsure/i);
  });

  it('shows generated repository paths and withholds malformed file labels', () => {
    const diff = ['.github/hypervibe-managed.json', '../private-path', '.github/workflows/test.yml\nrun private-command']
      .map(path => ({ field: 'file:' + path, from: 'Existing file', to: 'Update file contents' }));
    const { local, standalone } = pages([{ ...publication, diff }], 'repository');
    for (const html of [local, standalone]) {
      expect(html).toContain('.github/hypervibe-managed.json');
      expect(html).toContain('Unrecognized file path');
      expect(html).not.toMatch(/private-command|private-path/);
    }
  });
});
