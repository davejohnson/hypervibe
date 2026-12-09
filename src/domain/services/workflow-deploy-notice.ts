import { isMap, isScalar, isSeq, parseDocument } from 'yaml';

/** Read only GitHub's top-level event declaration. Unreadable YAML proves no change. */
function pushTrigger(workflow: string): boolean | undefined {
  const doc = parseDocument(workflow, { logLevel: 'silent' });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) return;
  const events = doc.contents.get('on', true);
  if (isMap(events)) return events.has('push');
  if (isScalar(events) && typeof events.value === 'string') return events.value === 'push';
  if (isSeq(events) && events.items.every(item => isScalar(item) && typeof item.value === 'string')) {
    return events.items.some(item => isScalar(item) && item.value === 'push');
  }
}

export function removedPushDeployNotice(previous: string | null | undefined, desired: string, environment: string): string | undefined {
  if (previous && previous !== desired && pushTrigger(previous) === true && pushTrigger(desired) === false) {
    return `Once this workflow is published, pushing code will no longer deploy to “${environment}”. To keep automatic deploys on push, set deploy.autoDeploy=true (or production=false for a non-production environment) in the spec for “${environment}” and re-plan.`;
  }
}
