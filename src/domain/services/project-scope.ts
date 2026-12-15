import type { Project } from '../entities/project.entity.js';

/** Use the repository shorthand or project name in setup commands. */
export function projectConnectionContext(project: Project, hints = getProjectScopeHints(project)) {
  const scope = hints.find(hint => !hint.includes('://') && !hint.includes('github.com/'));
  return { project: project.name, scope };
}

/**
 * Build ordered scope hints from a project's git remote and its name.
 * Most-specific first, so connection lookup can try exact then fallback.
 */
export function getProjectScopeHints(project: Project): string[] {
  // AWS and Azure sign-ins are saved under the project's name, with or without a git remote.
  // It comes last, so a connection scoped to the repository still wins.
  const named = project.name?.trim() ? [project.name.trim()] : [];
  if (!project.gitRemoteUrl) {
    return named;
  }

  const parsed = parseGitRemote(project.gitRemoteUrl);
  if (!parsed) {
    return named;
  }

  const hints: string[] = [];
  const fullScope = `${parsed.host}/${parsed.path}`;
  hints.push(fullScope);

  const pathParts = parsed.path.split('/').filter(Boolean);
  if (pathParts.length >= 2) {
    const ownerRepo = `${pathParts[pathParts.length - 2]}/${pathParts[pathParts.length - 1]}`;
    if (ownerRepo !== fullScope) {
      hints.push(ownerRepo);
    }
  }

  return [...hints, ...named.filter(name => !hints.includes(name))];
}

interface ParsedRemote {
  host: string;
  path: string;
}

function parseGitRemote(remoteUrl: string): ParsedRemote | null {
  const normalized = remoteUrl.trim().replace(/\.git$/i, '');

  try {
    const url = new URL(normalized);
    return {
      host: url.hostname.toLowerCase(),
      path: url.pathname.replace(/^\/+/, '').replace(/\/+$/, ''),
    };
  } catch {
    // Not a URL format, continue with SSH-like parsing.
  }

  const sshMatch = normalized.match(/^(?:ssh:\/\/)?(?:git@)?([^/:]+)[:/](.+)$/i);
  if (sshMatch) {
    return {
      host: sshMatch[1].toLowerCase(),
      path: sshMatch[2].replace(/^\/+/, '').replace(/\/+$/, ''),
    };
  }
  return null;
}
