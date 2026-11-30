import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { detectGitRemoteUrl, normalizeGitRemoteIdentity } from '../lib/git-remote.js';
import { projectSpecSchema } from '../domain/spec/spec.schema.js';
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

export function repositoryIdentity(remote?: string | null): string | null {
  if (!remote) return null;
  // Local Git servers (including offline mirrors) have no host/path identity.
  return normalizeGitRemoteIdentity(remote) ?? (path.isAbsolute(remote) ? createHash('sha256').update(remote).digest('hex') : null);
}

export async function verifyProductionCheckout(root: string, project: string, environment: string, reviewed?: ProductionSource,
  localReleaseExport?: (commit: string) => boolean): Promise<ProductionSource> {
  const repository = repositoryIdentity(detectGitRemoteUrl(root));
  const refs = await git(root, ['ls-remote', '--symref', '--', 'origin', 'HEAD'], 10_000);
  const defaultCommit = /^([0-9a-f]{40})\tHEAD$/m.exec(refs.out)?.[1];
  const defaultBranch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs.out)?.[1];
  if (!repository || !refs.ok || !defaultCommit || !defaultBranch) {
    throw new HvError('VALIDATION', 'Hypervibe could not read the production branch from origin. Check repository access and retry.');
  }
  // Read the branch selection from the published default branch. A feature branch cannot select itself.
  const configObject = defaultCommit + ':.hypervibe/spec.json';
  let config = await git(root, ['show', configObject]);
  if (!config.ok && (await git(root, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', 'origin', 'HEAD'], 10_000)).ok) {
    config = await git(root, ['show', configObject]);
  }
  let document: unknown;
  try { document = JSON.parse(config.out); } catch { /* report a missing or unreadable published setup below */ }
  const parsed = projectSpecSchema.safeParse(document);
  if (!config.ok || !parsed.success || parsed.data.project !== project || !parsed.data.environments[environment]) {
    throw new HvError('VALIDATION', 'Publish the production environment in the project setup on the repository’s default branch, then preview it again.');
  }
  const branch = parsed.data.environments[environment].deploy?.branch ?? 'main';
  const ref = 'refs/heads/' + branch;
  let commit: string | undefined = defaultCommit;
  if (branch !== defaultBranch) {
    const branchRef = await git(root, ['ls-remote', '--refs', '--', 'origin', ref], 10_000);
    const [sha, name] = branchRef.out.split('\t');
    commit = branchRef.ok && name === ref && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  }
  const head = await git(root, ['rev-parse', '--verify', 'HEAD']);
  if (!commit || !head.ok || head.out !== commit) {
    throw new HvError('VALIDATION', `Production uses the latest commit on origin/${branch}. Update this checkout to that commit and preview again.`);
  }
  if (reviewed && (reviewed.repository !== repository || reviewed.branch !== branch || reviewed.commit !== commit)) {
    throw new HvError('VALIDATION', 'Production changed since this plan was reviewed. Preview it again before applying.');
  }
  const changes = await git(root, ['status', '--porcelain', '--untracked-files=all', '--', '.hypervibe/spec.json', '.hypervibe/bindings.json', '.github/workflows']);
  if (!changes.ok || changes.out && !(changes.out === 'M .hypervibe/bindings.json' && localReleaseExport?.(commit))) {
    throw new HvError('VALIDATION', `Publish the changed project setup, bindings or workflows on ${branch} before using them for production.`);
  }
  return { repository, environment, branch, commit };
}
