import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

export interface ProjectServiceRemovalAuthority {
  requestDigest: string;
  specDigest: string;
  nativeName: string;
  nativeUid: string;
  etag: string;
  address: string;
}

const execution = new AsyncLocalStorage<{ authority: ProjectServiceRemovalAuthority; planId?: string }>();

/** New plans inherit this restriction as they are written, including a provider's intermediate plan. */
export function withProjectServiceRemoval<T>(
  authority: ProjectServiceRemovalAuthority,
  planId: string | undefined,
  run: () => T,
): T {
  return execution.run({ authority, planId }, run);
}

export function bindProjectExecutorPlan(plan: object): object {
  const scope = execution.getStore();
  return scope ? { ...plan, projectServiceRemoval: scope.authority } : plan;
}

export function requiresProjectExecutor(plan: unknown): boolean {
  return typeof plan === 'object' && plan !== null && Object.hasOwn(plan, 'projectServiceRemoval');
}

export function matchesProjectExecutorPlan(plan: unknown, id: string): boolean {
  const scope = execution.getStore();
  return (
    !!scope &&
    scope.planId === id &&
    requiresProjectExecutor(plan) &&
    isDeepStrictEqual((plan as Record<string, unknown>).projectServiceRemoval, scope.authority)
  );
}

export const projectExecutorRequired =
  'This saved plan requires its project executor and the operator who reviewed this service removal.';
