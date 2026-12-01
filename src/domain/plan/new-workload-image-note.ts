import type { PlanAction } from './plan.types.js';

/**
 * A plan never builds for an environment that already has a release, so a service it adds starts from the image
 * the last release built. When that image was not built from the commit being planned, the plan says so: a new
 * service whose code arrived after that release cannot start until the next one.
 */
export function newWorkloadImageNote(actions: PlanAction[], services: string[], image: { released: boolean; fromThisCommit: boolean }): string[] {
  if (!image.released || image.fromThisCommit) return [];
  const added = actions.filter(action => action.type === 'create' && action.resource.kind === 'service' && action.id === 'service:' + action.resource.name
    && services.includes(action.resource.name)).map(action => action.resource.name).sort();
  if (!added.length) return [];
  const many = added.length > 1;
  const names = many ? `${added.slice(0, -1).join(', ')} and ${added.at(-1)}` : added[0];
  return [`${names} ${many ? 'are new and start' : 'is new and starts'} from the image already released, not from this checkout. If ${many ? 'they need' : 'it needs'} code added since that release, `
    + `${many ? 'they fail' : 'it fails'} until the next release: release after this apply (hv_deploy, or a push where releases come from CI).`];
}
