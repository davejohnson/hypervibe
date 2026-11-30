import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import * as files from '../github-file-review.js';
import { compileEnvironmentTaskWorkflow } from '../environment-task-workflow.service.js';
import { PINNED_ACTIONS } from '../pinned-actions.js';
import { renderRuntimeObservationWorkflow } from '../runtime-observation-workflow.js';

const path = '.github/workflows/review.yml';
const workflow = (steps: unknown[], settings: Record<string, unknown> = {}) =>
  stringify({ on: 'workflow_dispatch', jobs: { review: { 'runs-on': 'ubuntu-latest', steps, ...settings } } });
const pin = PINNED_ACTIONS.codex.split(' # ')[0]!;
const revision = pin.split('@')[1]!;
const oldAction = { uses: 'openai/codex-action@v1' };
const newAction = { uses: pin };
const install = (version: string) =>
  `npm install --prefix "$RUNNER_TEMP/hypervibe-environment-task" --omit=dev --no-audit --no-fund @hypervibe/hypervibe@${version}`;

describe('managed GitHub file comparisons', () => {
  it('records the exact public action pin and helper version change in the plan returned by the provider', () => {
    const diff = files.reviewGitHubFile(path,
      workflow([oldAction, { run: install('0.1.35') + '\n' }]),
      workflow([newAction, { run: install('0.1.52') + '\n' }]));
    expect(diff.to).toContain(`Pin openai/codex-action from v1 to commit ${revision}`);
    expect(diff.to).toContain('@hypervibe/hypervibe');
    expect(diff.to).toContain('from 0.1.35 to 0.1.52');
    const comments = files.githubFileReviewComments(JSON.parse(JSON.stringify(diff)));
    expect(comments).toEqual([
      `Pin the OpenAI action to revision ${revision.slice(0, 7)} so this step keeps using it even if v1 changes.`,
      'Update the Hypervibe helper for environment tasks from 0.1.35 to 0.1.52.',
    ]);
  });

  it('describes only the pinned step when another step in the same job still follows the release tag', () => {
    const diff = files.reviewGitHubFile(path, workflow([{ ...oldAction }, { ...oldAction }]), workflow([newAction, oldAction]));
    expect(files.githubFileReviewComments(diff)).toEqual([
      `Pin the OpenAI action to revision ${revision.slice(0, 7)} so this step keeps using it even if v1 changes.`,
    ]);
  });

  it('identifies the pin and other changes when a command is inserted, an input changes and the job environment changes', () => {
    const diff = files.reviewGitHubFile(path,
      workflow([{ ...oldAction, with: { prompt: 'private-before-input' } }]),
      workflow([{ run: 'private-new-command' }, { ...newAction, with: { prompt: 'private-after-input' } }],
        { env: { PRIVATE_TEST: 'private-environment-value' } }));
    const summary = files.githubFileReviewComments(diff).join(' ');
    expect(summary).toContain(revision.slice(0, 7));
    expect(summary).toMatch(/also change.*job steps/i);
    expect(summary).toContain('job environment');
    expect(JSON.stringify(diff) + summary).not.toMatch(/private-|PRIVATE_TEST/);
  });

  it('separates the pin’s generated release comment from additional YAML comments or formatting', () => {
    const before = 'jobs:\n  review:\n    steps:\n      - uses: openai/codex-action@v1\n';
    const after = before.replace(oldAction.uses, PINNED_ACTIONS.codex);
    expect(files.githubFileReviewComments(files.reviewGitHubFile(path, before, after))).toHaveLength(1);
    for (const changed of ['# private-comment\n' + after, after.replace('# v1', '# private-comment'), '\n' + after]) {
      const diff = files.reviewGitHubFile(path, before, changed);
      expect(files.githubFileReviewComments(diff)).toContain('Also changes YAML comments or formatting');
      expect(JSON.stringify(diff)).not.toContain('private-comment');
    }
  });

  it('recognizes the install command in generated environment task, release and observer workflow YAML', () => {
    const staging = compileEnvironmentTaskWorkflow('staging-tester-setup', {
      kind: 'environment-task', enabled: true, environment: 'staging', service: 'web',
      command: ['node', 'tester.js'], inputs: {}, receiptCountKeys: [],
    });
    const release = readFileSync(new URL('../../../application/__tests__/fixtures/production-workflows-v0.1.52/engine.yml', import.meta.url), 'utf8');
    const observer = renderRuntimeObservationWorkflow({ repository: 'example/app', branch: 'main', environmentName: 'staging' });
    for (const [generated, purpose] of [[staging, 'environment tasks'], [release, 'releases'], [observer, 'runtime observation']]) {
      const withVersion = (version: string) => generated.replace(/@hypervibe\/hypervibe@\d+\.\d+\.\d+/, '@hypervibe/hypervibe@' + version);
      const diff = files.reviewGitHubFile(path, withVersion('0.1.35'), withVersion('0.1.52'));
      expect(files.githubFileReviewComments(diff)).toEqual([`Update the Hypervibe helper for ${purpose} from 0.1.35 to 0.1.52.`]);
    }
  });

  it('falls back to job steps for untrusted action references and lookalike install commands', () => {
    for (const [before, after] of [
      [{ uses: 'openai/codex-action@private-branch' }, newAction],
      [oldAction, { uses: 'openai/codex-action@' + 'f'.repeat(40) }],
      [{ uses: 'private-dependency/action@v1' }, newAction],
      [{ run: 'echo private-command\n' + install('0.1.35') }, { run: install('0.1.52') }],
      [{ run: install('0.1.35') }, { run: install('0.1.52') + '\necho private-command' }],
      [{ run: install('0.1.35-private-token') }, { run: install('0.1.52') }],
    ]) {
      const diff = files.reviewGitHubFile(path, workflow([before]), workflow([after]));
      expect(files.githubFileReviewComments(diff)).toEqual(['Changes job steps']);
      expect(JSON.stringify(diff)).not.toMatch(/private-|ffffffffff/);
    }
  });

  it('validates saved comments as data even if they imitate current pin, helper or section summaries', () => {
    const current = files.reviewGitHubFile(path, workflow([oldAction, { run: install('0.1.35') }]),
      workflow([newAction, { run: install('0.1.52') }]));
    for (const to of [
      current.to!.replace('from v1', 'from private-branch'),
      current.to!.replace(revision, 'private-revision'),
      current.to!.replace('0.1.35', '0.1.35-private-suffix'),
      current.to! + '\nprivate-command',
      'Changes job steps, private-value',
    ]) {
      const summary = files.githubFileReviewComments({ ...current, to }).join(' ');
      expect(summary).toMatch(/details|comparison/i);
      expect(summary).not.toContain('private-');
    }
  });

  it('preserves known legacy categories and distinguishes missing details, file creation, removal and an unread file', () => {
    const legacy = { field: 'file:' + path, from: 'Existing file', to: 'Changes event triggers, permissions, job steps' };
    expect(files.githubFileReviewComments(legacy)).toEqual([legacy.to]);
    expect(files.githubFileReviewComments({ field: legacy.field }).join(' ')).toMatch(/details|comparison/i);
    expect(files.githubFileReviewComments(files.reviewGitHubFile(path, null, 'present')).join(' ')).toMatch(/create/i);
    expect(files.githubFileReviewComments(files.reviewGitHubFile(path, 'present', null)).join(' ')).toMatch(/remove/i);
    expect(files.githubFileReviewComments(files.reviewGitHubFile(path, undefined, null)).join(' ')).toMatch(/read|unknown/i);
    expect(files.githubFileReviewComments(files.reviewGitHubFile(path, null, null))).toEqual(['No change']);
    expect(files.githubFileReviewComments({ field: 'env:SYNTHETIC', to: 'private-value' })).toEqual([]);
  });

  it('recognizes a generator header only in a comment', () => {
    const before = 'name: Managed by Hypervibe with hv_spec_set\n' + workflow([oldAction]);
    const diff = files.reviewGitHubFile(path, before, before.replace('hv_spec_set', 'hv_spec'));
    expect(files.githubFileReviewComments(diff)).toEqual(['Changes display name']);
  });
});
