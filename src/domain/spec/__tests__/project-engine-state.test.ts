import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { projectStateConfiguration, withProjectState } from '../../../adapters/providers/project-engine-state.js';
import type { ProjectStateBinding } from '../project-engine-state.js';
import type { Environment } from '../../entities/environment.entity.js';
import { cloudBucketBackupNames } from '../../../application/aws-azure-bucket-backups.js';

it.each(['aws', 'azure'] as const)('uses %s project state for original and later archive enrollments and keeps access setup private', provider => {
  const projectId = randomUUID(), environmentId = randomUUID(), subscription = randomUUID(), tenant = randomUUID();
  const scope = provider === 'aws' ? { provider, account: '111122223333', region: 'us-east-1' } as const
    : { provider, subscription, tenant, resourceGroup: 'hv-project' } as const;
  const repository = 'acme/site', name = 'site';
  const suffix = canonicalJsonSha256(scope.provider === 'aws' ? [repository, name, scope.account, scope.region]
    : [repository, name, scope.subscription, scope.tenant, scope.resourceGroup]);
  const store = scope.provider === 'aws' ? { ...scope, bucket: 'hv-state-' + suffix.slice(0, 24), key: 'arn:aws:kms:us-east-1:111122223333:key/' + randomUUID() }
    : { ...scope, account: 'hvst' + suffix.slice(0, 20), vault: 'hv-st-' + suffix.slice(0, 18) };
  const source = { provider, projectId, environmentId, partition: 'environment' as const };
  const enrollment = cloudBucketBackupNames(source, 'uploads', 'site').state;
  const lineage = randomUUID();
  const projectState: ProjectStateBinding = { version: 1, stage: 'active', environment: environmentId, project: projectId, repository, store,
    partitions: [{ environmentId, partition: source.partition }, { environmentId: enrollment.environmentId, partition: enrollment.partition, lineage }] };
  const env = { id: environmentId, projectId, platformBindings: { projectState } } as unknown as Environment;
  const auth = withProjectState({ env: {}, redact: [] }, env, repository, scope, name);
  if (provider === 'aws') {
    const database = { ...source, partition: 'project-shared' as const };
    expect(auth.projectState?.(database)).toEqual(projectStateConfiguration(store, database));
    expect(auth.projectState?.({ ...database, environmentId: randomUUID() })).toBeUndefined();
  }
  expect(auth.projectState?.(enrollment)).toEqual({ ...projectStateConfiguration(store, enrollment), lineage });
  expect(auth.projectState?.(cloudBucketBackupNames(source, 'photos', 'site').state)?.backend).toBeDefined();
  expect(auth.projectState?.({ ...source, environmentId: 'private-identity-bootstrap', partition: 'project-shared' })).toBeUndefined();
  expect(() => withProjectState({env: {}, redact: []}, env, 'other/repo', scope, name)).toThrow(/repository/);
});
