import type { Environment } from '../domain/entities/environment.entity.js';
import { GOOGLE_BUILD_SOURCE_LOCATION } from '../domain/services/cloud-prepare.js';
import { projectStateBindingSchema } from '../domain/spec/project-engine-state.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';

/** A nearby default alone says nothing about residency. Only review explicit restrictions. */
export function residencyWarnings(spec: Pick<ProjectSpec, 'project' | 'environments'>, selected?: string, environment?: Environment | null,
  observed?: { database?: Record<string, unknown>; backup?: { location: string }; azureSetup?: unknown }) {
  return Object.entries(spec.environments).flatMap(([name, { hosting, database }]) => {
    const { provider, allowedRegions: allowed } = hosting;
    if (!allowed || (selected && selected !== name)) return [];
    const places = allowed.join(', ');
    const notes = [`Data residency for ${spec.project}/${name} (${places}).`];
    const check = (label: string, region: unknown) => {
      if (typeof region !== 'string' || region === 'unknown' || !/^[a-z][a-z0-9-]{1,40}$/.test(region)) {
        notes.push(`${label} location is unverified.`);
        return;
      }
      notes.push(`${label} is in ${region}${allowed.some(place => place.toLowerCase() === region) ? '' : ', outside ' + places}.`);
    };
    if (provider === 'cloudrun') {
      notes.push(`Google setup puts build source in the ${GOOGLE_BUILD_SOURCE_LOCATION} multi-region. Google chooses where to replicate new secrets.`);
    } else if (provider === 'aws') {
      notes.push('AWS uses the app region for build storage and runtime secrets in Parameter Store.');
    } else if (provider === 'azure') {
      if (observed?.azureSetup) check('Azure setup', observed.azureSetup);
      notes.push('Azure uses the app region for images and the setup region for project state and Key Vault. Vault copies may be elsewhere.');
    } else return [];
    if (environment?.name === name) {
      const binding = projectStateBindingSchema.safeParse(environment.platformBindings.projectState).data;
      if (binding?.stage === 'active' && binding.project === environment.projectId && binding.environment === environment.id
        && binding.store.provider === (provider === 'cloudrun' ? 'gcp' : provider) && 'region' in binding.store) {
        check('The recorded infrastructure state store', binding.store.region);
      }
    }
    const db = observed?.database;
    if (database && observed && 'database' in observed) {
      const verified = db?.provider === provider && db.state === 'present';
      check('The database server', verified ? db.serverRegion : undefined);
      if (verified && db.geoRedundantBackup === 'Enabled') notes.push('Geographic backups are enabled. The second region is unverified.');
    }
    if (provider === 'cloudrun' && database?.automatedBackups && observed && 'backup' in observed) {
      check('The latest automatic database backup', observed.backup?.location);
    }
    notes.push(`If all copies must stay in ${places}, pause approval until you can confirm the locations of secrets, backups and infrastructure state.`);
    return [notes.join(' ')];
  });
}
