import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { GITHUB_PULL_REQUEST_PAGE_SIZE, type GitHubWorkflowPublicationPort, type GitHubPullRequestSummary, type PublicationAuditPort } from '../ports/github-workflow-publication.port.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import type { ManagedGitHubFile } from './github-infrastructure.service.js';

type Change = {operation: 'updated' | 'added' | 'removed'; path: string; review?: ManagedGitHubFile['review']};

export async function publishManagedWorkflow(params: {
  adapter: GitHubWorkflowPublicationPort; audit: PublicationAuditPort; owner: string; repo: string; repository: string; baseBranch: string; baseSha: string;
  legacyBranch: string; desiredFiles: ManagedGitHubFile[]; retiredPaths: string[]; reviewedFileHashes?: Record<string, string | null>;
  title: string; body: (changes: Change[]) => string;
}) {
  const {adapter, audit, owner, repo, repository, baseBranch, baseSha, legacyBranch} = params;
  const blocked = (message: string) => ({success: false, status: 'blocked' as const, message});
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const intent = canonicalJsonSha256({repository, baseBranch, legacyBranch,
    files: params.desiredFiles.map(file => ({path: file.path, hash: digest(file.content)})), retiredPaths: params.retiredPaths});
  const inFamily = (name: string) => name.startsWith(legacyBranch)
    && /^(?:-v2|-after-[1-9]\d*|-at-[a-f0-9]{40}(?:-[1-9]\d*)?)?$/.test(name.slice(legacyBranch.length));
  const exactPull = (pull: GitHubPullRequestSummary, branch: string) => Number.isSafeInteger(pull.number) && pull.number > 0
    && pull.base.ref === baseBranch && pull.head.ref === branch && /^[a-f0-9]{40}$/.test(pull.head.sha)
    && [pull.head.repo, pull.base.repo].every(source => source?.full_name.toLowerCase() === repository.toLowerCase());
  const pending = (pull: GitHubPullRequestSummary) => ({success: false, status: 'pending' as const,
    message: 'Review the managed workflow pull request before deploying.',
    data: {repository, branch: pull.head.ref, head: pull.head.sha, baseBranch, pullRequestNumber: pull.number, pullRequestUrl: pull.html_url}});
  const readRefs = async () => {
    // Only live work can conflict. Deleted branches and their receipts are never traversed.
    const refs = new Map<string, string>();
    for (const ref of await adapter.listMatchingRefs(owner, repo, 'heads/' + legacyBranch)) {
      if (!ref.ref.startsWith('refs/heads/' + legacyBranch) || !/^[a-f0-9]{40}$/.test(ref.object.sha)) {
        throw new Error('Unexpected publication ref');
      }
      const name = ref.ref.slice('refs/heads/'.length);
      if (!inFamily(name)) continue;
      if (refs.has(name)) throw new Error('Duplicate publication ref');
      refs.set(name, ref.object.sha);
    }
    return refs;
  };
  const readOpen = async (refs: Map<string, string>) => {
    const seen = new Set<number>();
    let open: GitHubPullRequestSummary | undefined;
    for (let page = 1; ; page++) {
      const pulls = await adapter.listPullRequests(owner, repo, {state: 'open', page});
      for (const pull of pulls) {
        if (pull.state !== 'open' || seen.has(pull.number)) throw new Error('Unstable open reviews');
        seen.add(pull.number);
        if (!inFamily(pull.head.ref)) continue;
        if (open || !exactPull(pull, pull.head.ref) || pull.merged_at !== null || refs.get(pull.head.ref) !== pull.head.sha) {
          return blocked('Review the active publication branches and pull requests before publishing another workflow.');
        }
        open = pull;
      }
      if (pulls.length < GITHUB_PULL_REQUEST_PAGE_SIZE) break;
    }

    return open;
  };
  try {
    const refs = await readRefs();
    const open = await readOpen(refs);
    if (open && 'status' in open) return open;
    let active = open?.head.ref;
    for (const [name, sha] of refs) {
      if (name === active) continue;
      const history = await adapter.listPullRequests(owner, repo, {state: 'all', head: owner + ':' + name});
      // Only the current tip matters. A closed proposal with this exact head leaves no pending work.
      if (history.some(pull => pull.state !== 'closed')) return blocked('Publication changed during observation. Retry with a fresh plan.');
      const latest = history.sort((a, b) => b.number - a.number)[0];
      if (latest && exactPull(latest, name) && latest.head.sha === sha) continue;
      if (active || history.length) return blocked('Review the unfinished work on ' + name + ' before publishing another workflow.');
      active = name;
    }

    const stem = legacyBranch + '-at-' + baseSha;
    let branch = active ?? stem;
    // Do not reuse the name of a closed proposal even when its branch was
    // deleted and the default branch has not advanced. Otherwise a lost PR
    // creation could look like the old, definitively closed proposal.
    if (!active) {
      for (let index = 0; ; index++) {
        branch = index ? stem + '-' + index : stem;
        if (refs.has(branch)) continue;
        const collisions = await adapter.listPullRequests(owner, repo, {head: owner + ':' + branch, state: 'all'});
        if (!collisions.length) break;
        if (collisions.some(pull => pull.state !== 'closed' || !exactPull(pull, branch))) {
          return blocked('The proposed branch is already in use. Check the open reviews and retry.');
        }
      }
    }
    const scope = canonicalJsonSha256({repository, baseBranch, branch});
    const receipt = active ? audit.findByResource('github-workflow-publication', scope, 1).at(0)?.details : undefined;
    const recorded = receipt && receipt.head === refs.get(branch) && receipt.intent === intent
      && (!open || !receipt.pullNumber || receipt.pullNumber === open.number);
    if (open && recorded) return pending(open);
    // The v2 and -after publishers built the same deterministic Git object.
    // Only an exact open review can identify their proposal without a receipt.
    const recoverable = branch.startsWith(stem) || (open && branch !== legacyBranch && open.base.sha === baseSha);
    if (active && !recorded && !recoverable) {
      return blocked('Review or finish the existing publication on ' + branch + ' before applying another publication.');
    }
    const changes: Change[] = [];
    const files: Array<{path: string; content: string | null}> = [];
    for (const file of [...params.desiredFiles, ...params.retiredPaths.map(path => ({path, content: null, review: undefined}))]) {
      const current = await adapter.getFileContent(owner, repo, file.path, baseSha);
      if (params.reviewedFileHashes && params.reviewedFileHashes[file.path] !== (current === null ? null : digest(current))) {
        return blocked('A managed file changed after planning. Review the current contents in a fresh plan.');
      }
      if (current === file.content) continue;
      files.push({path: file.path, content: file.content});
      changes.push({operation: file.content === null ? 'removed' : current === null ? 'added' : 'updated', path: file.path, review: file.review});
    }
    if (!files.length) return blocked('The workflow already matches the default branch. Run hv_plan to record convergence.');
    // The adapter builds the exact Git object deterministically, including the parent,
    // full tree, identity and timestamp. A matching live head can restore a lost receipt.
    const head = recorded ? String(receipt.head)
      : await adapter.createPublicationCommit(owner, repo, baseSha, 'Publish reviewed Hypervibe workflows (' + intent + ')', files);
    if (active && head !== refs.get(branch)) return blocked('The publication head changed. Review the existing branch before publishing.');
    const details = {repository, branch, baseBranch, baseSha: recorded ? receipt.baseSha : baseSha, head, intent};
    if (!recorded) audit.create({action: 'github.workflow.prepare', resourceType: 'github-workflow-publication', resourceId: scope, details});
    const base = await adapter.getRef(owner, repo, 'heads/' + baseBranch);
    if (base?.ref !== 'refs/heads/' + baseBranch || base.object.sha !== baseSha) return blocked('The default branch changed. Review a fresh plan before publishing.');
    if (!active) {
      if (!isDeepStrictEqual(refs, await readRefs())) return blocked('Publication branches changed. Review a fresh plan.');
      try { await adapter.createRef(owner, repo, 'refs/heads/' + branch, head); }
      catch { /* Verify the actual ref in case the acknowledgement was lost. */ }
    }
    const observed = await adapter.getRef(owner, repo, 'heads/' + branch);
    if (observed?.ref !== 'refs/heads/' + branch || observed.object.sha !== head) return blocked('GitHub has not confirmed the exact publication branch. Review the ref and retry the same plan.');
    // Old and new clients can select different branch names. Check the family
    // both before proposing and after a possibly lost acknowledgement.
    refs.set(branch, head);
    const checkReview = async () => {
      if (!isDeepStrictEqual(refs, await readRefs())) return blocked('Publication branches changed. Review a fresh plan.');
      const pull = await readOpen(refs);
      if (!pull || 'status' in pull) return pull;
      return pull.head.ref === branch && pull.head.sha === head && (!open || open.number === pull.number)
        ? pull : blocked('Another publication is in progress. Review the existing proposal.');
    };
    let verified = await checkReview();
    if (!verified && !open) {
      try { await adapter.createPullRequest(owner, repo, {head: branch, base: baseBranch, title: params.title, body: params.body(changes), draft: false}); }
      catch { /* Concurrent creates and lost acknowledgements require the same exact observation. */ }
      verified = await checkReview();
    }
    if (!verified) return blocked('GitHub has not confirmed an open pull request for the reviewed commit. Check the publication branch and retry this plan.');
    if ('status' in verified) return verified;
    audit.create({action: 'github.workflow.propose', resourceType: 'github-workflow-publication', resourceId: scope,
      details: {...details, pullNumber: verified.number}});
    return pending(verified);
  } catch {
    return blocked('GitHub publication evidence could not be read. Check repository access and retry the reviewed plan.');
  }
}
