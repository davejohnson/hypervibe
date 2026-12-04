import { expect, it } from 'vitest';
import { mergeRepoPlatformBindings, publicPlatformBindings } from '../repo-bindings-file.js';
import type { Environment } from '../../entities/environment.entity.js';

const image = (char: string) => `111122223333.dkr.ecr.us-west-2.amazonaws.com/hv-app-live@sha256:${char.repeat(64)}`;
const environment = (aws: Record<string, unknown>): Environment => ({ id: 'env', projectId: 'project', name: 'live',
  platformBindings: { provider: 'aws', services: { web: { serviceId: 'arn:web' } }, aws }, createdAt: new Date(), updatedAt: new Date() }) as never;
const facts = { imageUri: image('a'), webImageUri: image('b'), pendingReleaseImage: image('c'), imageHasDockerfile: true };

it('writes nothing a release changes into the committed file', () => {
  const published = publicPlatformBindings(environment({ kind: 'opentofu', databaseName: 'app', ...facts }), undefined);
  expect(published.aws).toEqual({ kind: 'opentofu', databaseName: 'app' });
  // Two releases in a row leave the file byte-for-byte the same.
  expect(publicPlatformBindings(environment({ kind: 'opentofu', databaseName: 'app', ...facts, imageUri: image('d') }), undefined)).toEqual(published);
});

it('keeps this computer\'s own record when the file is pulled, whatever the file says', () => {
  const local = { provider: 'aws', aws: { kind: 'opentofu', ...facts } };
  expect(mergeRepoPlatformBindings(local, { provider: 'aws', aws: { kind: 'opentofu' } }).aws).toEqual({ kind: 'opentofu', ...facts });
  // A file from an earlier version still names an image. It never replaces what this computer released.
  const earlier = { provider: 'aws', aws: { kind: 'opentofu', imageUri: image('e'), imageHasDockerfile: false, webImageUri: image('f') } };
  expect(mergeRepoPlatformBindings(local, earlier).aws).toEqual({ kind: 'opentofu', ...facts });
  // Nor does it add a web image this computer's release did not have.
  expect(mergeRepoPlatformBindings({ provider: 'aws', aws: { kind: 'opentofu', imageUri: image('a') } }, earlier).aws).toEqual({ kind: 'opentofu', imageUri: image('a') });
});

it('takes an earlier file\'s record only when this computer has none', () => {
  const earlier = { provider: 'aws', aws: { kind: 'opentofu', imageUri: image('e'), imageHasDockerfile: true } };
  expect(mergeRepoPlatformBindings({ provider: 'aws', aws: { kind: 'opentofu' } }, earlier).aws).toEqual(earlier.aws);
});

it('does not carry an image into an environment the file says was removed', () => {
  const removed = { provider: 'aws', aws: { kind: 'opentofu', tornDownAt: '2026-11-30T00:00:00.000Z' } };
  expect(mergeRepoPlatformBindings({ provider: 'aws', aws: { kind: 'opentofu', ...facts } }, removed).aws).toEqual(removed.aws);
});

it('applies the same rule to Azure, and leaves other values and older AWS bindings as they are', () => {
  const azure = { kind: 'opentofu', image: 'registry/app@sha256:' + 'a'.repeat(64), imageCommit: 'a'.repeat(40), imageEvidence: 'release',
    verifiedWebReleases: { web: { image: 'registry/app@sha256:' + 'a'.repeat(64) } }, buildRegistry: { loginServer: 'registry' }, imageUri: 'kept' };
  expect(publicPlatformBindings({ ...environment({}), platformBindings: { provider: 'azure', azure } } as never, undefined).azure)
    .toEqual({ kind: 'opentofu', buildRegistry: { loginServer: 'registry' }, imageUri: 'kept' });
  expect(mergeRepoPlatformBindings({ provider: 'azure', azure }, { provider: 'azure', azure: { kind: 'opentofu', image: 'registry/app@sha256:' + 'b'.repeat(64) } }).azure)
    .toMatchObject({ image: azure.image, imageCommit: azure.imageCommit, imageEvidence: 'release' });
  expect(publicPlatformBindings(environment({ imageUri: image('a') }), undefined).aws).toEqual({ imageUri: image('a') });
});
