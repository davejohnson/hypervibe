import type { Deployment, Service } from '@aws-sdk/client-ecs';

import { taskDefinitionIdentity } from '../../../domain/spec/aws-task-definition.js';
export { taskDefinitionIdentity };

export function matchesTaskDefinitionFamily(value: string | undefined, bound: string): boolean {
  const current = taskDefinitionIdentity(value); const recorded = taskDefinitionIdentity(bound);
  return !!current && !!recorded && current.familyArn === recorded.familyArn;
}

/** Callers select the primary deployment for the task revision they are observing. */
export function ecsWorkerRolloutStatus(service: Service, deployment: Deployment): 'ready' | 'failed' | 'unknown' {
  if (deployment.rolloutState === 'FAILED') return 'failed';
  return deployment.rolloutState === 'COMPLETED' && service.status === 'ACTIVE' && service.pendingCount === 0
    && typeof service.desiredCount === 'number' && service.runningCount === service.desiredCount ? 'ready' : 'unknown';
}
