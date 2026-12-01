import { expect, it } from 'vitest';
import { newWorkloadImageNote } from '../new-workload-image-note.js';
import type { PlanAction } from '../plan.types.js';

const action = (name: string, type: PlanAction['type'], kind = 'service'): PlanAction =>
  ({ id: `${kind}:${name}`, type, resource: { kind, name, provider: 'aws' }, reason: '' }) as PlanAction;
const services = ['web', 'worker', 'nightly'];

it('says which image a service added to a released environment starts from, and how to move it on', () => {
  const [note, ...rest] = newWorkloadImageNote([action('nightly', 'create'), action('worker', 'update'), action('web', 'noop')], services, { released: true, fromThisCommit: false });
  expect(rest).toEqual([]);
  expect(note).toBe('nightly is new and starts from the image already released, not from this checkout. If it needs code added since that release, '
    + 'it fails until the next release: release after this apply (hv_deploy, or a push where releases come from CI).');
});

it('names every added service once', () => {
  expect(newWorkloadImageNote([action('nightly', 'create'), action('worker', 'create')], services, { released: true, fromThisCommit: false })[0])
    .toMatch(/^nightly and worker are new and start from the image already released/);
});

it('says nothing when the release was built from this commit, on a first launch, or when no service is added', () => {
  expect(newWorkloadImageNote([action('nightly', 'create')], services, { released: true, fromThisCommit: true })).toEqual([]);
  expect(newWorkloadImageNote([action('nightly', 'create')], services, { released: false, fromThisCommit: false })).toEqual([]);
  expect(newWorkloadImageNote([action('nightly', 'update'), action('files', 'create', 'storage'), action('other', 'create')], services, { released: true, fromThisCommit: false })).toEqual([]);
});
