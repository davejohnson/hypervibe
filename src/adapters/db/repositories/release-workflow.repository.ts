import { createHash } from 'node:crypto';
import { getDb } from '../sqlite.adapter.js';
import { HYPERVIBE_VERSION } from '../../../version.js';

const digest = (content: string) => createHash('sha256').update(content).digest('hex');

/**
 * The release workflow files this installation wrote, by content. A later
 * Hypervibe can recognize an earlier file from this record after its own
 * template has changed. The record stays local: a copy in the repository could
 * be edited by whoever edited the workflow.
 */
export class ReleaseWorkflowRepository {
  remember(projectId: string, environmentName: string, content: string): void {
    getDb().prepare(`INSERT OR IGNORE INTO release_workflow_records(project_id, environment_name, content_hash, writer_version, recorded_at)
      VALUES (?, ?, ?, ?, ?)`).run(projectId, environmentName, digest(content), HYPERVIBE_VERSION, new Date().toISOString());
  }

  wrote(projectId: string, environmentName: string, content: string): boolean {
    return getDb().prepare('SELECT 1 FROM release_workflow_records WHERE project_id = ? AND environment_name = ? AND content_hash = ?')
      .get(projectId, environmentName, digest(content)) !== undefined;
  }
}
