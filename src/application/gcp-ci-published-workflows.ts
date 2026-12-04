import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import type { GitHubAdapter } from '../adapters/providers/github/github.adapter.js';
import type { GcpCiReleaseScope } from '../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import type { RecordedCiIdentity } from '../adapters/providers/gcp/gcp-ci-identity-adoption.js';

type RetainedRelease = GcpCiReleaseScope & RecordedCiIdentity;

/** A repository-wide legacy provider also admits older published jobs without a GitHub environment.
 * Narrowing that trust must not quietly disable a working release from another branch. */
export async function verifyPublishedGcpWorkflows(github: Pick<GitHubAdapter, 'getRef' | 'getFileContent'>,
  repository: string, defaultBranch: string | undefined, releases: RetainedRelease[]) {
  if (!defaultBranch || !releases.length) throw new Error('GitHub could not verify the published release workflows for this Google project.');
  const [owner, repo] = repository.split('/');
  const digest = createHash('sha256');
  for (const release of releases) {
    const file = '.github/workflows/hypervibe-release-' + release.environmentName + '.yml';
    for (const branch of new Set([defaultBranch, release.branch])) {
      const ref = await github.getRef(owner!, repo!, 'heads/' + branch);
      const sha = ref?.object.sha;
      if (!sha || !/^[a-f0-9]{40}$/.test(sha) || ref.ref !== 'refs/heads/' + branch || ref.object.type !== 'commit') {
        throw new Error('GitHub could not verify branch ' + branch + ' for ' + file + '.');
      }
      const content = await github.getFileContent(owner!, repo!, file, sha);
      if (!content?.startsWith('# Managed by Hypervibe.')) throw new Error('The managed release workflow ' + file + ' could not be verified on ' + branch + '.');
      const workflow = parse(content);
      const job = workflow?.jobs?.release;
      const auth = Array.isArray(job?.steps) ? job.steps.filter((step: { uses?: string }) => step?.uses?.startsWith('google-github-actions/auth@')) : [];
      const events = { ...(release.autoDeploy && { push: { branches: [release.branch] } }), workflow_dispatch: {} };
      if (!isDeepStrictEqual(workflow?.on, events) || !isDeepStrictEqual(Object.keys(workflow.jobs ?? {}), ['release'])
        || job?.environment !== release.environmentName || job.if !== "github.ref == 'refs/heads/" + release.branch + "'"
        || auth.length !== 1 || auth[0].with?.workload_identity_provider !== release.provider || auth[0].with?.service_account !== release.releaseIdentity) {
        const publishedBranches = workflow?.on?.push?.branches;
        const push = Array.isArray(publishedBranches) && publishedBranches.length === 1 && typeof publishedBranches[0] === 'string'
          && /^[A-Za-z0-9_./-]{1,200}$/.test(publishedBranches[0]) ? ' It triggers pushes to ' + publishedBranches[0] + '.' : '';
        const environment = job && !Object.hasOwn(job, 'environment') ? ' Its release job has no GitHub environment.' : '';
        throw new Error('Changing Google release access would disable or change the published workflow ' + file + ' on ' + branch + '.' + push + environment
          + ' Reconcile its triggers, release branch (' + release.branch + '), GitHub environment (' + release.environmentName
          + ') and Google identity with the declared release before previewing release access again.');
      }
      digest.update(JSON.stringify([file, branch, content]));
    }
  }
  return digest.digest('hex');
}
