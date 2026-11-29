import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { observeDedicatedCloudSql } from './dedicated-cloud-sql-observation.js';

/** True only for an observed daily standard backup configuration on this migration's dedicated Cloud SQL database. */
export async function observeMigrationDatabaseBackups(project: Project, destination: Environment, target: EnvironmentSpec): Promise<boolean> {
  try {
    const instance = await observeDedicatedCloudSql(project, destination, target);
    if (!instance?.standardBackupsEnabled) return false;
    const { database, read } = instance;
    // The logical database can have disappeared even while the instance is still backing up.
    const logical = await read(`/databases/${encodeURIComponent(database.databaseName)}`, new URLSearchParams({ fields: 'project,instance,name' }));
    if (logical.status !== 200) return false;
    const observed = await logical.json() as { project?: string; instance?: string; name?: string };
    return observed.project === database.gcpProjectId && observed.instance === database.instanceName && observed.name === database.databaseName;
  } catch {
    return false;
  }
}
