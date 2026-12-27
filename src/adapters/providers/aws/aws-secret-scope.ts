import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import { resolveEnvironmentWorkloadAccess } from '../../../domain/services/workload-access.js';
import { awsRuntimeRoleArn, awsServiceRoleArn } from './tofu/aws-engine.identity.js';

/**
 * The declared secrets of one environment that name services, as the AWS engine reads them
 * (secret key to service names). Undefined when none does: the environment then keeps its
 * single runtime role and its generated configuration does not change.
 */
export function awsSecretScopes(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string): Record<string, string[]> | undefined {
  const scoped: Array<[string, string[]]> = Object.entries(resolveEnvironmentWorkloadAccess(spec, environmentName).scopedStoredSecrets)
    .map(([key, services]) => [key, [...services]]);
  return scoped.length ? Object.fromEntries(scoped) : undefined;
}

/**
 * The role a workload's task definition must name (task and execution role alike): its own
 * when a limited secret or service-scoped federated OIDC credential names the service,
 * otherwise the environment's shared runtime role. `family` is the workload's ECS task family.
 */
export function awsWorkloadRoleArn(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string, target: { accountId: string; prefix: string }, service: string, family: string): string {
  const access = resolveEnvironmentWorkloadAccess(spec, environmentName);
  return access.workloads[service]?.identity.kind === 'dedicated'
    ? awsServiceRoleArn(target.accountId, family)
    : awsRuntimeRoleArn(target);
}
