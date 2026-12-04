import { execFileSync, execSync } from 'child_process';
import path from 'path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * Detect the git remote URL of the current working directory.
 */
export function detectGitRemoteUrl(startDir = process.cwd()): string | null {
  try {
    return execSync('git remote get-url origin', {
      cwd: startDir,
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Resolve the exact commit checked out in a repository. Branch names are
 * mutable, so deployment plans persist this full SHA as their code boundary.
 */
export function resolveGitHeadCommitSha(
  startDir = process.cwd(),
  requiredCommittedFile?: string
): string | null {
  try {
    if (requiredCommittedFile) {
      const relativePath = path.relative(startDir, path.resolve(requiredCommittedFile));
      if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        return null;
      }
      execFileSync('git', ['ls-files', '--error-unmatch', '--', relativePath], {
        cwd: startDir,
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      execFileSync('git', ['diff', '--quiet', 'HEAD', '--', relativePath], {
        cwd: startDir,
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    const sha = execSync('git rev-parse --verify HEAD', {
      cwd: startDir,
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim().toLowerCase();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Normalize a Git remote to a credential-free host/path identity for comparison.
 * Supports URL and scp-style SSH remotes without assuming a hosting provider.
 */
export function normalizeGitRemoteIdentity(remoteUrl?: string): string | null {
  if (!remoteUrl) return null;
  const normalized = remoteUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!normalized) return null;
  if (/^(?:\.\.?[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(normalized)) return null;

  try {
    const url = new URL(normalized);
    const host = url.host.toLowerCase();
    const repoPath = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    return host && repoPath ? `${host}/${repoPath}` : null;
  } catch {
    // Not a URL format, continue with SSH-like parsing.
  }

  const sshMatch = normalized.match(/^(?:ssh:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+)$/i);
  if (!sshMatch) return null;
  const host = sshMatch[1].toLowerCase();
  const repoPath = sshMatch[2].replace(/^\/+/, '').replace(/\/+$/, '');
  return host && repoPath ? `${host}/${repoPath}` : null;
}

/** Exact repository identity for recorded owners and published commits. */
export function repositoryIdentity(remote?: string | null): string | null {
  if (!remote) return null;
  if (/^file:/i.test(remote)) {
    try {
      const file = new URL(remote);
      const local = file.host ? file.href : fileURLToPath(file);
      return createHash('sha256').update(local).digest('hex');
    } catch { return null; }
  }
  const network = normalizeGitRemoteIdentity(remote);
  if (network) return network.startsWith('github.com/') ? network.toLowerCase() : network;
  return path.isAbsolute(remote) ? createHash('sha256').update(remote).digest('hex') : null;
}

/** Compare a provider's GitHub source slug or remote URL with a desired source. */
export function normalizeGitSourceRepo(repo?: string): string | undefined {
  return repo?.trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase() || undefined;
}

/**
 * Parse an "owner/repo" pair from a GitHub remote URL.
 * Supports https, ssh://, and scp-style (git@github.com:owner/repo) remotes.
 * Returns null for non-GitHub remotes.
 */
export function parseGitHubRepoFromRemote(remoteUrl?: string): string | null {
  if (!remoteUrl) {
    return null;
  }

  const normalized = remoteUrl.trim().replace(/\.git$/i, '');

  try {
    const url = new URL(normalized);
    if (url.hostname.toLowerCase() !== 'github.com') {
      return null;
    }
    const parts = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : null;
  } catch {
    // Not a URL format, continue with SSH-like parsing.
  }

  const sshMatch = normalized.match(/^(?:ssh:\/\/)?(?:git@)?github\.com[:/](.+)$/i);
  if (!sshMatch) {
    return null;
  }

  const parts = sshMatch[1].replace(/^\/+/, '').split('/').filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : null;
}

/**
 * Parse the repository path from a remote without assuming a hosting provider.
 * Preserves nested repository namespaces.
 */
export function parseRepositoryPathFromRemote(remoteUrl?: string): string | null {
  const identity = normalizeGitRemoteIdentity(remoteUrl);
  if (!identity) return null;
  const slash = identity.indexOf('/');
  const repositoryPath = slash >= 0 ? identity.slice(slash + 1) : '';
  return repositoryPath || null;
}

/**
 * Normalize a git remote to a canonical https clone URL for build systems.
 * GitHub remotes become https://github.com/owner/repo.git; anything else
 * passes through trimmed.
 */
export function normalizeGitRemoteForBuild(remoteUrl?: string): string | undefined {
  if (!remoteUrl) {
    return undefined;
  }

  const trimmed = remoteUrl.trim();
  const repo = parseGitHubRepoFromRemote(trimmed);
  if (repo) {
    return `https://github.com/${repo}.git`;
  }

  return trimmed.length > 0 ? trimmed : undefined;
}
