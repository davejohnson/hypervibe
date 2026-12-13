import { execFile } from 'node:child_process';
import { detectGitRemoteUrl, repositoryIdentity } from '../lib/git-remote.js';
import { projectSpecSchema, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { stripRetiredSpecFields } from '../domain/spec/retired-spec-fields.js';
import type { ProductionSource } from '../lib/production-source.js';
import { HvError } from './results.js';

function git(root: string, args: string[], timeout = 5_000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = execFile('git', ['--no-replace-objects', ...args], { cwd: root, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', SSH_ASKPASS: 'true', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never' } },
    (error, stdout) => resolve({ ok: !error, out: String(stdout ?? '').trim() }));
    child.stdin?.end();
  });
}

export { repositoryIdentity };

export async function readOriginBranch(root: string, branch: string) {
  const ref = 'refs/heads/' + branch;
  const result = await git(root, ['ls-remote', '--refs', '--', 'origin', ref], 10_000);
  const [sha, name] = result.out.split('\t');
  return { sha: result.ok && name === ref && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined, absent: result.ok && !result.out };
}

export async function readPublishedSetup(root: string) {
  const refs = await git(root, ['ls-remote', '--symref', '--', 'origin', 'HEAD'], 10_000);
  const defaultCommit = /^([0-9a-f]{40})\tHEAD$/m.exec(refs.out)?.[1];
  const defaultBranch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs.out)?.[1];
  if (refs.ok && !refs.out) {
    const advertised = await git(root, ['ls-remote', '--refs', '--', 'origin'], 10_000);
    if (advertised.ok && !advertised.out) return {};
  }
  if (!refs.ok || !defaultCommit || !defaultBranch) {
    throw new HvError('VALIDATION', 'Hypervibe could not read the project’s default branch from origin. Check repository access and retry.');
  }
  // Read the branch selection from the published default branch. A feature branch cannot select itself.
  const configObject = defaultCommit + ':.hypervibe/spec.json';
  let config = await git(root, ['show', configObject]);
  if (!config.ok && (await git(root, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', 'origin', 'HEAD'], 10_000)).ok) {
    config = await git(root, ['show', configObject]);
  }
  if (!config.ok) {
    const tree = await git(root, ['ls-tree', defaultCommit, '--', '.hypervibe/spec.json']);
    if (tree.ok && !tree.out) return { defaultCommit, defaultBranch };
  }
  let document: unknown;
  try { document = JSON.parse(config.out); } catch { /* report a missing or unreadable published setup below */ }
  const parsed = projectSpecSchema.safeParse(stripRetiredSpecFields(document).document);
  if (!parsed.success) throw new HvError('VALIDATION', 'Hypervibe could not read the published project setup. Check .hypervibe/spec.json on the default branch.');
  return { defaultCommit, defaultBranch, spec: parsed.data };
}

export async function readSpecAtCommit(root: string, commit: string): Promise<ProjectSpec | undefined> {
  const config = await git(root, ['show', `${commit}:.hypervibe/spec.json`]);
  if (!config.ok) return undefined;
  let document: unknown;
  try { document = JSON.parse(config.out); } catch { return undefined; }
  const parsed = projectSpecSchema.safeParse(stripRetiredSpecFields(document).document);
  return parsed.success ? parsed.data : undefined;
}

export async function verifyProductionCheckout(root: string, project: string, environment: string, reviewed?: ProductionSource,
  { published, localBindingExport, ownWrites, teardownTarget, moveHint }: { published?: Awaited<ReturnType<typeof readPublishedSetup>>; localBindingExport?: (commit: string) => boolean;
    /** Files this command, or the command that started it, wrote itself after the checkout was found published and clean. Workflows are never among them. */
    ownWrites?: (admitted: { repository: string; commit: string }) => { bindings?: boolean; spec?: boolean };
    /** For teardown, unpublished edits limited to other environments may wait for one combined cleanup PR if the target itself matches origin. */
    teardownTarget?: { specUnchanged: (commit: string) => boolean | Promise<boolean>; bindingsUnchanged: (commit: string) => boolean };
    /** Say how a move continues, when the only unpublished file is the one a move writes. */
    moveHint?: boolean } = {}): Promise<ProductionSource> {
  const { spec, defaultBranch, defaultCommit } = published ?? await readPublishedSetup(root);
  const repository = repositoryIdentity(detectGitRemoteUrl(root));
  if (!repository || !defaultCommit || !defaultBranch || spec?.project !== project || !spec.environments[environment]) {
    throw new HvError('VALIDATION', 'Publish the production environment in the project setup on the repository’s default branch, then preview it again.');
  }
  const branch = spec.environments[environment].deploy?.branch ?? 'main';
  let commit: string | undefined = defaultCommit;
  if (branch !== defaultBranch) {
    const branchRef = await readOriginBranch(root, branch);
    commit = branchRef.sha;
    // Updating the checkout cannot help when the branch production deploys from was never published.
    if (branchRef.absent) {
      throw new HvError('VALIDATION', `Production deploys from the branch ${branch}, which origin does not have. The repository’s default branch is ${defaultBranch}. `
        + (spec.environments[environment].deploy?.branch ? `Publish ${branch}, or change` : `Hypervibe uses main when no branch is chosen. Set`)
        + ` deploy.branch for ${environment} to the branch production should deploy from, publish that setup on ${defaultBranch}, then preview again.`);
    }
  }
  const head = await git(root, ['rev-parse', '--verify', 'HEAD']);
  if (!commit || !head.ok || head.out !== commit) {
    throw new HvError('VALIDATION', `Production uses the latest commit on origin/${branch}. Update this checkout to that commit and preview again.`);
  }
  if (reviewed && (reviewed.repository !== repository || reviewed.branch !== branch || reviewed.commit !== commit)) {
    throw new HvError('VALIDATION', 'Production changed since this plan was reviewed. Preview it again before applying.');
  }
  const changes = await git(root, ['status', '--porcelain', '--untracked-files=all', '--', '.hypervibe/spec.json', '.hypervibe/bindings.json', '.github/workflows']);
  const own = changes.ok && changes.out ? ownWrites?.({ repository, commit }) : undefined;
  const written = (line: string) => (own?.bindings && line.trim() === 'M .hypervibe/bindings.json') || (own?.spec && line.trim() === 'M .hypervibe/spec.json');
  let targetUnchanged = false;
  if (changes.ok && changes.out && teardownTarget && !/[/\\]|\.\./.test(environment)) {
    const provider = spec.environments[environment].hosting.provider;
    const slug = environment.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    const [specStatus, bindingsStatus, workflowStatus] = await Promise.all([
      git(root, ['status', '--porcelain', '--untracked-files=all', '--', '.hypervibe/spec.json']),
      git(root, ['status', '--porcelain', '--untracked-files=all', '--', '.hypervibe/bindings.json']),
      git(root, ['status', '--porcelain', '--untracked-files=all', '--', `.github/workflows/hypervibe-release-${environment}.yml`, `.github/workflows/deploy-${provider}-${slug}.yml`]),
    ]);
    targetUnchanged = specStatus.ok && bindingsStatus.ok && workflowStatus.ok && !workflowStatus.out
      && (!specStatus.out || await teardownTarget.specUnchanged(commit))
      && (!bindingsStatus.out || teardownTarget.bindingsUnchanged(commit));
  }
  if (!changes.ok || changes.out && !targetUnchanged && !(changes.out === 'M .hypervibe/bindings.json' && localBindingExport?.(commit)) && !changes.out.split('\n').every(written)) {
    const move = moveHint && changes.ok && changes.out.trim() === 'M .hypervibe/bindings.json'
      ? ' If a move between environments wrote these records, continue it with hv_migrate and the same planId instead: it accepts the records it wrote itself.' : '';
    throw new HvError('VALIDATION', `Publish the changed project setup, bindings or workflows on ${branch} before using them for production.${move}`);
  }
  return { repository, environment, branch, commit };
}
