import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import { federatedAwsOutboundAudiences } from '../../../domain/services/workload-identity-federation.js';
import { awsRuntimeRoleArn, awsServiceRoleArn } from './tofu/aws-engine.identity.js';

/**
 * The declared secrets of one environment that name services, as the AWS engine reads them
 * (secret key to service names). Undefined when none does: the environment then keeps its
 * single runtime role and its generated configuration does not change.
 */
export function awsSecretScopes(spec: Pick<ProjectSpec, 'secrets'>, environmentName: string): Record<string, string[]> | undefined {
  const secrets = (spec.secrets ?? {}) as Record<string, { ownership?: string; environments: string[]; services?: string[] } | undefined>;
  const scoped = Object.entries(secrets)
    .filter(([, secret]) => secret?.ownership !== 'federated' && secret?.services && secret.environments.includes(environmentName))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, secret]) => [key, [...secret!.services!].sort()] as const);
  return scoped.length ? Object.fromEntries(scoped) : undefined;
}

/**
 * The role a workload's task definition must name (task and execution role alike): its own
 * when a limited secret or service-scoped federated OIDC credential names the service,
 * otherwise the environment's shared runtime role. `family` is the workload's ECS task family.
 */
export function awsWorkloadRoleArn(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string, target: { accountId: string; prefix: string }, service: string, family: string): string {
  const namedBySecret = Object.values(awsSecretScopes(spec, environmentName) ?? {}).some((services) => services.includes(service));
  const namedByFederated = Boolean(
    spec.environments?.[environmentName]
    && federatedAwsOutboundAudiences(spec, environmentName)?.byService[service]?.length
  );
  return (namedBySecret || namedByFederated) ? awsServiceRoleArn(target.accountId, family) : awsRuntimeRoleArn(target);
}
