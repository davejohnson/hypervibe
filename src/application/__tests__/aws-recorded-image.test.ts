import { expect, it } from 'vitest';
import { recordedImageBelongs } from '../infrastructure-engine-aws-release.js';

const target = { accountId: '111122223333', region: 'us-west-2', prefix: 'hv-app-testing' };
const registry = '111122223333.dkr.ecr.us-west-2.amazonaws.com/hv-app-testing';

it('accepts the tag the first apply records, so a new environment can make its first release', () => {
  // Observed live on 2026-11-30: the first apply stored `<registry>:<commit>-hv3` and the release that followed was refused.
  expect(recordedImageBelongs(`${registry}:dd77d5662c60ed4b2b67bbb15aa85226639be6ed-hv3`, target)).toBe(true);
});

it('accepts the digest a release records', () => {
  expect(recordedImageBelongs(`${registry}@sha256:${'a'.repeat(64)}`, target)).toBe(true);
});

it.each([
  undefined,
  `111122223333.dkr.ecr.us-west-2.amazonaws.com/hv-app-testing-other:tag`,
  `111122223333.dkr.ecr.us-west-2.amazonaws.com/hv-app-testing/nested:tag`,
  `999999999999.dkr.ecr.us-west-2.amazonaws.com/hv-app-testing@sha256:${'a'.repeat(64)}`,
  `111122223333.dkr.ecr.eu-west-1.amazonaws.com/hv-app-testing:tag`,
  `${registry}@sha256:short`,
  registry,
])('refuses an image outside this environment\'s registry (%s)', (image) => {
  expect(recordedImageBelongs(image, target)).toBe(false);
});
