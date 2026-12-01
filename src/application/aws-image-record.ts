import type { Environment } from '../domain/entities/environment.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { EngineWorkloadBinding } from '../domain/ports/workload-diagnostics.port.js';
import { awsLatestTaskImages, usesAwsWebCommand, type AwsReleaseTarget } from '../adapters/providers/aws/aws-release.client.js';
import { observeAwsExpressIdentity } from '../adapters/providers/aws/aws-manual-release-target.js';
import { taskDefinitionIdentity } from '../adapters/providers/aws/aws-task-identity.js';

export interface RecoveredAwsImages { imageUri: string; webImageUri?: string }

/**
 * The image record of an environment whose workloads exist, read from AWS. A release keeps this record on the
 * computer that made it, so every other computer starts here. The ordinary image is the one a worker, a scheduled
 * job or a web service without its own start command runs; the web image is the one a web service with a start
 * command runs. Returns undefined when no existing workload runs the ordinary image, and reports any failed read.
 */
export async function readAwsImageRecord(target: Pick<AwsReleaseTarget, 'region' | 'credentials' | 'accountId' | 'prefix'>,
  spec: ProjectSpec['environments'][string], bound: Record<string, EngineWorkloadBinding>): Promise<RecoveredAwsImages | undefined | { unknown: string }> {
  const registry = `${target.accountId}.dkr.ecr.${target.region}.amazonaws.com/${target.prefix}`;
  const running: Record<string, string> = {};
  for (const [name, workload] of Object.entries(bound).sort(([a], [b]) => a.localeCompare(b))) {
    if (!spec.services[name]) continue;
    try {
      if (workload.resourceType === 'ecs-express') {
        const { service } = await observeAwsExpressIdentity(target, workload);
        const image = service.activeConfigurations?.length === 1 ? service.activeConfigurations[0]!.primaryContainer?.image : undefined;
        if (!image) return { unknown: `AWS reported no single running image for the web service ${name}.` };
        running[name] = image;
      } else if (workload.resourceType === 'ecs-service' || workload.resourceType === 'ecs-task') {
        const family = taskDefinitionIdentity((workload as { taskDefinitionArn?: string }).taskDefinitionArn)?.family;
        if (!family) return { unknown: `The recorded task for ${name} has no task family.` };
        const read = await awsLatestTaskImages(target, [family]);
        if ('unknown' in read) return read;
        if (!read.images[family]) return { unknown: `AWS has no task revision for ${name}, which is recorded as created.` };
        running[name] = read.images[family];
      }
    } catch {
      return { unknown: `AWS could not confirm the running image of ${name}. Check the AWS connection and try again.` };
    }
  }
  const own = (image: string | undefined) => image !== undefined && (image.startsWith(registry + '@sha256:') || image.startsWith(registry + ':'));
  const ordinary = Object.keys(running).filter(name => !usesAwsWebCommand(spec.services[name]!)).map(name => running[name]).find(own);
  const web = Object.keys(running).filter(name => usesAwsWebCommand(spec.services[name]!)).map(name => running[name]).find(own);
  if (!ordinary) return;
  return { imageUri: ordinary, ...(web ? { webImageUri: web } : {}) };
}

/** True when the environment's workloads were created but this computer has no record of their image. */
export function lacksAwsImageRecord(environment: Environment): boolean {
  const aws = environment.platformBindings.aws as { kind?: string; imageUri?: string; tornDownAt?: string } | undefined;
  return aws?.kind === 'opentofu' && !aws.imageUri && !aws.tornDownAt && Object.keys(environment.platformBindings.services ?? {}).length > 0;
}
