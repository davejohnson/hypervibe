import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as yaml } from 'yaml';
import { githubSpecSchema } from '../../spec/spec.schema.js';
import { compileManagedGitHubFiles } from '../github-infrastructure.service.js';

describe('managed Hyperteam backlog review', () => {
  it('loads the distributed reviewer in a bare Node process and rejects an untrusted trigger', () => {
    const runner = fileURLToPath(new URL('../../../../templates/hyperteam/backlog-review.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [runner], { encoding: 'utf8', env: { GITHUB_EVENT_NAME: 'pull_request' } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('a scheduled or manually dispatched GitHub Actions run');
  });

  it('publishes the scoped daily workflow and standalone reviewer in the managed file set', () => {
    const github = githubSpecSchema.parse({ backlogReview: true });
    const files = compileManagedGitHubFiles(github, undefined, [], 'shop/invoices');
    const caller = files.find(file => file.path === '.github/workflows/hyperteam-backlog.yml')!;
    const runner = files.find(file => file.path === '.github/hyperteam/backlog-review.mjs')!;
    const flow = yaml(caller.content);
    expect(flow.on.schedule).toHaveLength(1);
    expect(flow.jobs.review.if).toContain("github.repository == 'shop/invoices'");
    expect(flow.permissions).toEqual({ actions: 'read', contents: 'read', issues: 'write', 'pull-requests': 'write' });
    expect(flow.jobs.review.steps).toContainEqual(expect.objectContaining({ run: 'node .github/hyperteam/backlog-review.mjs' }));
    expect(runner.content).toContain('runScheduledBacklog');
    expect(runner.content).not.toMatch(/from ['"](?!node:)[^'"]+['"];?$/m);
    const retired = compileManagedGitHubFiles({ ...github, backlogReview: false }, undefined, [], 'shop/invoices');
    expect(retired.some(f => f.path === caller.path || f.path === runner.path)).toBe(false);
  });
});
