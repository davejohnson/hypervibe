import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import type { Project } from '../entities/project.entity.js';
import { detectGitRemoteUrl } from '../../lib/git-remote.js';

const projectRepo = new ProjectRepository();

/**
 * Shared project resolver used across all tools.
 *
 * Resolution order:
 * 1. projectId (exact lookup)
 * 2. projectName (exact lookup)
 * 3. Git remote URL of cwd → findByGitRemoteUrl
 * 4. Fallback: if only one project exists, return it
 * 5. Otherwise null
 */
export function resolveProject(opts: {
  projectId?: string;
  projectName?: string;
}): Project | null {
  if (opts.projectId) {
    return projectRepo.findById(opts.projectId);
  }
  if (opts.projectName) {
    return projectRepo.findByName(opts.projectName);
  }

  // Try git remote auto-detection
  const remoteUrl = detectGitRemoteUrl();
  if (remoteUrl) {
    const match = projectRepo.findByGitRemoteUrl(remoteUrl);
    if (match) return match;
  }

  // Fallback: single project
  const all = projectRepo.findAll();
  if (all.length === 1) return all[0];

  return null;
}

export { detectGitRemoteUrl };
